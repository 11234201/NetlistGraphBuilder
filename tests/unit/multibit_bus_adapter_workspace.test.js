import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import Elk from "../../vendor/elkjs-0.11.1/lib/elk.bundled.js";
import { buildCompareWorkspace } from "../../src/app/compareWorkspace.js";
import { applyWorkspaceOverrides } from "../../src/app/layoutWorkspace.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { createLayoutGolden, getLayoutGoldenState } from "../../src/domains/netlist/layout_golden.js";
import { NETLIST_BUS_PROJECTION_VERSION } from "../../src/domains/netlist/netlist_bus_projection.js";
import { parseCellConfig } from "../../src/infer/cellConfig.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { MeasuredElkLayoutProvider } from "../../src/layout/measured_elk_layout.js";
import { getConnectionPoint } from "../../src/layout/nodeGeometry.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { createNetlistNodePrimitive } from "../../src/domains/netlist/netlist_scene_presentation.js";
import { serializeSvgPrimitive } from "../../src/render/svg_scene_renderer.js";

const fixture = file => readFile(new URL(`../fixtures/multibit/${file}`, import.meta.url), "utf8");
const source = await fixture("01_vector_mux.v");
const splitSource = await fixture("11_split_bit_fanout.v");
const overlappingSplitSource = `module t(input [3:0] a,output [1:0] wide_out,output bit_out,output [2:0] joined);
  OP_BUF wide(.A(a[1:0]),.Y(wide_out)); OP_BUF bit(.A(a[0]),.Y(bit_out));
  assign joined={wide_out,bit_out}; endmodule`;
const cellConfig = parseCellConfig(await fixture("01_vector_mux_cell_config.json"));
const bus = { connectionMode: "bus", gateSymbolMode: "rectangle" };

function node(graph, id) { return graph.nodes.find(candidate => candidate.id === id); }

function assertSameContact(actual, expected) {
  assert.ok(Math.abs(actual.x - expected.x) < 1e-8 && Math.abs(actual.y - expected.y) < 1e-8,
    `route ended at ${actual.x}, ${actual.y}; expected ${expected.x}, ${expected.y}`);
}

function assertRoutedU5(graph) {
  const split = graph.nodes.find(candidate => candidate.gateKind === "split" && candidate.busAdapter?.nodeId === "cell:u5");
  const join = graph.nodes.find(candidate => candidate.gateKind === "join" && candidate.busAdapter?.nodeId === "cell:u3" && candidate.busAdapter.pin === "B");
  assert.ok(split && join, "u5 must have a bus tap and u3.B must have a terminal Join");
  assert.deepEqual(split.busAdapter.taps.map(tap => tap.rangeLabel), ["[1]", "[0]"]);
  const trunk = graph.edges.find(edge => edge.source === join.id && edge.target === "cell:u3" && edge.targetPin === "B");
  const common = getConnectionPoint(join, join.busAdapter.commonPin, "source");
  const input = getConnectionPoint(node(graph, "cell:u3"), "B", "target");
  assertSameContact(trunk.points[0], common);
  assertSameContact(trunk.points.at(-1), input);
  assert.ok(Math.abs(common.x - input.x) + Math.abs(common.y - input.y) <= 64,
    `u3.B Join-to-pin distance was ${Math.abs(common.x - input.x) + Math.abs(common.y - input.y)}px`);
  assert.equal(graph.layoutStatus, "routed");
  assert.deepEqual(validateLayoutGraph(graph, { checkBounds: true }), []);
}

for (const provider of [getLayoutProvider(), new MeasuredElkLayoutProvider({ elkFactory: () => new Elk() })]) {
  test(`${provider.id} routes an overlapping slice through one Split pin per bit and a Join at the wide load`, async () => {
    const module = parseVerilog(overlappingSplitSource).modules[0];
    const before = JSON.stringify(module);
    const { graph } = await buildModuleWorkspace({ module, layoutProvider: provider,
      useFanoutHubs: false, presentationPolicy: bus });
    const split = graph.nodes.find(candidate => candidate.gateKind === "split" &&
      candidate.busAdapter?.nodeId === 'bus-port:["input","a"]');
    const join = graph.nodes.find(candidate => candidate.gateKind === "join" &&
      candidate.busAdapter?.nodeId === "cell:wide" && candidate.busAdapter.pin === "A");
    assert.ok(split && join);
    assert.deepEqual(split.busAdapter.taps.map(tap => tap.rangeLabel), ["[3]", "[2]", "[1]", "[0]"]);
    const bitZero = split.busAdapter.taps.at(-1);
    const outgoing = graph.edges.filter(edge => edge.source === split.id && edge.sourcePin === bitZero.pin);
    assert.deepEqual(outgoing.map(edge => edge.target).sort(), [join.id, "cell:bit"].sort());
    const contact = getConnectionPoint(split, bitZero.pin, "source");
    for (const edge of outgoing) {
      assertSameContact(edge.points[0], contact);
      assertSameContact(edge.points.at(-1), getConnectionPoint(node(graph, edge.target), edge.targetPin, "target"));
    }
    const physical = graph.wireRoutes.filter(route => outgoing.some(edge => route.logicalEdgeIds.includes(edge.id)));
    assert.equal(physical.length, 1);
    assert.ok(outgoing.every(edge => physical[0].logicalEdgeIds.includes(edge.id)));
    const joinTrunk = graph.edges.find(edge => edge.source === join.id && edge.target === "cell:wide" && edge.targetPin === "A");
    assert.ok(joinTrunk);
    assertSameContact(joinTrunk.points[0], getConnectionPoint(join, join.busAdapter.commonPin, "source"));
    assertSameContact(joinTrunk.points.at(-1), getConnectionPoint(node(graph, "cell:wide"), "A", "target"));
    const outputJoin = graph.nodes.find(candidate => candidate.gateKind === "join" &&
      candidate.busAdapter?.nodeId === 'bus-port:["output","joined"]');
    assert.ok(outputJoin);
    assert.deepEqual(graph.edges.filter(edge => edge.target === outputJoin.id).map(edge => edge.source).sort(),
      ["cell:wide", "cell:bit"].sort());
    assert.equal(graph.layoutStatus, "routed");
    assert.deepEqual(validateLayoutGraph(graph), []);
    assert.equal(JSON.stringify(module), before);
  });

  test(`${provider.id} draws every Split bit and branches repeated loads from one physical pin`, async () => {
    const module = parseVerilog(splitSource).modules[0];
    const original = JSON.stringify(module);
    const { graph } = await buildModuleWorkspace({ module, layoutProvider: provider,
      useFanoutHubs: false, presentationPolicy: bus });
    const split = graph.nodes.find(candidate => candidate.gateKind === "split" &&
      candidate.busAdapter.nodeId === 'bus-port:["input","a"]');
    assert.ok(split);
    assert.deepEqual(split.busAdapter.taps.map(tap => tap.rangeLabel), ["[3]", "[2]", "[1]", "[0]"]);
    const repeated = split.busAdapter.taps.at(-1);
    const branches = graph.edges.filter(edge => edge.source === split.id && edge.sourcePin === repeated.pin);
    assert.equal(branches.length, 2);
    const contact = getConnectionPoint(split, repeated.pin, "source");
    for (const edge of branches) {
      assertSameContact(edge.points[0], contact);
      assertSameContact(edge.points.at(-1), getConnectionPoint(node(graph, edge.target), edge.targetPin, "target"));
    }
    const physical = graph.wireRoutes.filter(route => branches.some(edge => route.logicalEdgeIds.includes(edge.id)));
    assert.equal(physical.length, 1);
    assert.ok(branches.every(edge => physical[0].logicalEdgeIds.includes(edge.id)));
    const touchesRoute = point => physical[0].segments.some(({ start, end }) =>
      point.x >= Math.min(start.x, end.x) - 0.01 && point.x <= Math.max(start.x, end.x) + 0.01 &&
      point.y >= Math.min(start.y, end.y) - 0.01 && point.y <= Math.max(start.y, end.y) + 0.01 &&
      Math.abs((end.x - start.x) * (point.y - start.y) - (end.y - start.y) * (point.x - start.x)) < 0.01);
    assert.ok(touchesRoute(contact));
    assert.ok(branches.every(edge => touchesRoute(edge.points.at(-1))));
    assert.deepEqual(split.busAdapter.taps.filter(tap => !graph.edges.some(edge =>
      edge.source === split.id && edge.sourcePin === tap.pin)).map(tap => tap.rangeLabel), ["[3]", "[1]"]);
    const svg = serializeSvgPrimitive(createNetlistNodePrimitive(split));
    assert.deepEqual([...svg.matchAll(/data-tap-range="(\[\d+\])"/g)].map(match => match[1]),
      ["[3]", "[2]", "[1]", "[0]"]);
    assert.equal(graph.layoutStatus, "routed");
    assert.deepEqual(validateLayoutGraph(graph), []);
    assert.equal(JSON.stringify(module), original);
  });

  test(`${provider.id} draws u5's tap order and routes the compact u3.B Join to the measured pin`, async () => {
    const design = parseVerilog(source);
    const previous = JSON.stringify(design);
    const { graph } = await buildModuleWorkspace({ module: design.modules[0], moduleLibrary: design.modules,
      cellConfig, layoutProvider: provider, presentationPolicy: bus });
    assertRoutedU5(graph);
    assert.equal(JSON.stringify(design), previous);
  });

  test(`${provider.id} keeps u3 Joins routed when Adjust moves the consumer left or right`, async () => {
    const design = parseVerilog(source);
    const { autoGraph } = await buildModuleWorkspace({ module: design.modules[0], moduleLibrary: design.modules,
      cellConfig, layoutProvider: provider, presentationPolicy: bus });
    const original = node(autoGraph, "cell:u3");
    const originalJoins = autoGraph.nodes.filter(candidate => candidate.gateKind === "join" && candidate.busAdapter?.nodeId === original.id);
    assert.equal(originalJoins.length, 2);
    for (const delta of [-24, 24]) {
      const position = { x: original.x + delta, y: original.y };
      const moved = applyWorkspaceOverrides(autoGraph, { nodePositions: new Map([[original.id, position]]) });
      assertSameContact(node(moved, original.id), position);
      assertRoutedU5(moved);
      for (const join of originalJoins) {
        assertSameContact(node(moved, join.id), { x: join.x + delta, y: join.y });
      }
    }
    assertRoutedU5(autoGraph);
  });
}

test("Compare applies compact adapters only to its Buses side", async () => {
  const design = parseVerilog(`${source}\n${source.replace("module top", "module peer")}`);
  const [leftModule, rightModule] = design.modules;
  const { graphs } = await buildCompareWorkspace({ leftModule, rightModule, moduleLibrary: design.modules,
    cellConfig, layoutProvider: getLayoutProvider(), presentationPolicies: { left: bus, right: { ...bus, connectionMode: "bits" } } });
  assertRoutedU5(graphs.left);
  assert.ok(graphs.right.nodes.every(candidate => !candidate.busAdapter));
  assert.ok(graphs.right.edges.some(edge => edge.net === "w12[1]" && edge.target === "cell:u3"));
  assert.equal(graphs.right.layoutStatus, "routed");
});

test("replaying unchanged real node coordinates from an old Golden keeps the validated compact routes", async () => {
  const design = parseVerilog(source);
  const options = { module: design.modules[0], moduleLibrary: design.modules, layoutProvider: getLayoutProvider(),
    cellConfig, presentationPolicy: bus };
  const before = await buildModuleWorkspace(options);
  const snapshot = createLayoutGolden(before.graph, { layoutOptions: { display: { presentationPolicy: bus } } });
  const restored = getLayoutGoldenState({ ...snapshot, projection: { version: 1, connectionMode: "bus" } });
  assert.ok(restored.skippedBusAdapterGeometry > 0);
  const next = await buildModuleWorkspace({ ...options, nodePositions: restored.nodePositions, nodeSizes: restored.nodeSizes });
  assert.equal(next.graph, next.autoGraph);
  assertRoutedU5(next.graph);
});

test("v14 Golden preserves matching adapter coordinates and rebuilds identity from the current source", async () => {
  const [module] = parseVerilog(await fixture("identity_a.v")).modules;
  const options = { module, moduleLibrary: [module], layoutProvider: getLayoutProvider(), presentationPolicy: bus };
  const { graph } = await buildModuleWorkspace(options);
  const snapshot = createLayoutGolden(graph, { layoutOptions: { display: { presentationPolicy: bus } } });
  const saved = getLayoutGoldenState({ ...snapshot, projection: { version: 14, connectionMode: "bus" } });
  assert.equal(saved.skippedBusAdapterGeometry, undefined);
  assert.ok(!JSON.stringify(snapshot).includes("sourceSignalSpan"));
  const next = await buildModuleWorkspace({ ...options, savedProjectionVersion: saved.projection.version,
    nodePositions: saved.nodePositions, nodeSizes: saved.nodeSizes });
  assert.equal(next.graph.busProjection.version, NETLIST_BUS_PROJECTION_VERSION);
  const trunks = next.graph.edges.filter(edge => edge.busAdapterNodeId);
  assert.deepEqual(trunks.map(edge => edge.logicalSignalRange?.signalId).sort(), ["sum", "y"]);
  for (const edge of trunks) {
    const adapter = node(next.graph, edge.busAdapterNodeId);
    assert.deepEqual(saved.nodePositions.get(adapter.id), { x: adapter.x, y: adapter.y });
  }
  assert.deepEqual(validateLayoutGraph(next.graph, { checkBounds: true, checkOverlaps: true }), []);
});
