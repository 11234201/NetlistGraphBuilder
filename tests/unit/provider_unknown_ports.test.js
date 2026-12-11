import assert from "node:assert/strict";
import test from "node:test";
import Elk from "../../vendor/elkjs-0.11.1/lib/elk.bundled.js";
import { createMockDesign } from "../../tools/mock_eda_provider.mjs";
import { providerModuleToIr } from "../../src/domains/netlist/provider_ir_adapter.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { ElkLayoutProvider } from "../../src/layout/elkLayoutProvider.js";
import { MeasuredAnchorLayoutProvider } from "../../src/layout/measured_anchor_layout.js";
import { MeasuredElkLayoutProvider } from "../../src/layout/measured_elk_layout.js";
import { createMeasuredLayoutGraph } from "../../src/contracts/measured_graph.js";
import { getConnectionPoint, getPort } from "../../src/layout/nodeGeometry.js";
import { renderSvgScene } from "../../src/render/svg_scene_renderer.js";
import { createWorkspaceRenderController } from "../../src/app/workspace_render_controller.js";
import { createAppState } from "../../src/app/appState.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { sanitizeLogDetails } from "../../src/foundation/log_details.js";

const providers = () => [getLayoutProvider(), new ElkLayoutProvider({ elkFactory: () => new Elk() })];
const neutralProviders = () => [new MeasuredAnchorLayoutProvider(), new MeasuredElkLayoutProvider({ elkFactory: () => new Elk() })];
const geometry = graph => graph.nodes.map(node => ({ id: node.id, x: node.x, y: node.y, width: node.width, height: node.height,
  ports: node.ports.map(port => ({ ...port })) })).sort((a, b) => a.id < b.id ? -1 : 1);

test("actual Provider DTO unknown/unconnected pins survive IR, both measured providers and SVG", async () => {
  const design = createMockDesign(1, 8), original = design.get("top");
  assert.ok(original.cells.some(cell => cell.pins.some(pin => pin.direction === "unknown")));
  for (const provider of providers()) {
    const module = providerModuleToIr(original), before = JSON.stringify(module);
    const options = { module, moduleLibrary: [...design.values()].map(dto => dto === original ? module : providerModuleToIr(dto)),
      layoutProvider: provider, useFanoutHubs: false };
    const result = await buildModuleWorkspace(options);
    const unknownCell = result.graph.nodes.find(node => node.ref?.pins?.some(pin => pin.direction === "unknown"));
    const pin = unknownCell.ports.find(pin => pin.direction === "unknown");
    assert.ok(pin); assert.ok(["left", "right", "top", "bottom"].includes(pin.side));
    assert.ok(Number.isFinite(pin.x) && Number.isFinite(pin.y));
    assert.equal(unknownCell.ref.pins.find(source => source.pin === pin.rawPin).direction, "unknown");
    assert.ok(original.connections.some(connection => connection.cellId === unknownCell.ref.instance && connection.pinId === pin.rawPin && connection.signal === null));
    assert.ok(renderSvgScene(result.scene).includes(pin.rawPin));
    assert.equal(result.graph.validationMetrics.total, 0); assert.equal(JSON.stringify(module), before);
    const permutedDto = { ...original, cells: [...original.cells].reverse(), connections: [...original.connections].reverse() };
    const permuted = providerModuleToIr(permutedDto);
    const repeated = await buildModuleWorkspace({ ...options, module: permuted,
      moduleLibrary: options.moduleLibrary.map(value => value === module ? permuted : value) });
    assert.deepEqual(geometry(repeated.graph), geometry(result.graph), provider.id + " source permutation");
  }
});

test("unknown terminals keep exact physical anchors and distinct source/target geometry roles", async () => {
  const diagram = { nodes: [{ id: "source" }, { id: "target" }], edges: [{ id: "edge", source: "source", sourcePin: "unresolved", target: "target", targetPin: "unresolved" }] };
  const nodes = new Map([
    ["source", { width: 80, height: 60, ports: [
      { id: "known", pin: "other", direction: "output", side: "right", x: 80, y: 10 },
      { id: "unresolved", pin: "U", direction: "unknown", side: "right", x: 80, y: 40 }], connectionOffsets: { source: { x: 5, y: 0 }, target: { x: 0, y: 0 } } }],
    ["target", { width: 80, height: 60, ports: [
      { id: "known", pin: "other", direction: "input", side: "left", x: 0, y: 10 },
      { id: "unresolved", pin: "U", direction: "unknown", side: "left", x: 0, y: 40 }], connectionOffsets: { source: { x: 0, y: 0 }, target: { x: -3, y: 0 } } }]
  ]);
  const measured = createMeasuredLayoutGraph(diagram, { nodes });
  for (const provider of neutralProviders()) {
    const result = await provider.layoutMeasured(measured);
    assert.equal(result.validationMetrics.total, 0);
    assert.equal(getPort(result.nodes[0], "unresolved", "source").direction, "unknown");
    assert.deepEqual(result.edges[0].points[0], getConnectionPoint(result.nodes[0], "unresolved", "source"));
    assert.deepEqual(result.edges[0].points.at(-1), getConnectionPoint(result.nodes[1], "unresolved", "target"));
    const permuted = await provider.layoutMeasured(createMeasuredLayoutGraph({ ...diagram, nodes: [...diagram.nodes].reverse() }, { nodes }));
    assert.deepEqual(geometry(permuted), geometry(result), provider.id + " node permutation");
  }
});

test("invalid unknown-port geometry keeps the original measured diagnostic at the owning failure boundary", () => {
  const diagram = { nodes: [{ id: "source" }], edges: [] };
  let original;
  try { createMeasuredLayoutGraph(diagram, { nodes: new Map([["source", { width: 80, height: 60,
    ports: [{ id: "unknown:U", direction: "unknown", side: "left", x: NaN, y: 10 }] }]]) }); }
  catch (error) { original = error; }
  assert.equal(original.code, "geometry.measured-port-invalid");
  assert.deepEqual(original.diagnostic, { phase: "measure", entityIds: ["source"], portId: "unknown:U", reason: "nonfinite-coordinate" });
  const state = createAppState(DEFAULT_LAYOUT_POLICY), entries = [], rejected = [];
  const controller = createWorkspaceRenderController({ state, elements: {}, services: { logProcess: (...args) => entries.push(args), setStatus() {} } });
  controller.handleLayoutFailure(original, { layoutProviderOverride: { id: "elk-layered", label: "ELK" }, requestId: 7,
    onFailed: error => rejected.push(error) });
  assert.deepEqual(rejected, [original]); assert.equal(entries.length, 1);
  assert.equal(entries[0][3].error, original); assert.equal(entries[0][3].operation, "layout.provider");
  assert.equal(entries[0][3].requestId, 7); assert.equal(sanitizeLogDetails(entries[0][3]).error.diagnostic.reason, "nonfinite-coordinate");
  assert.match(sanitizeLogDetails(entries[0][3]).error.stack, /createMeasuredLayoutGraph/);
});
