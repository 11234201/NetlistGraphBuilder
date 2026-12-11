import assert from "node:assert/strict";
import test from "node:test";
import { buildAdjustedView } from "../../src/application/adjusted_view.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { createNetlistScene, renderSchematicSvg } from "../../src/domains/netlist/netlist_scene.js";
import { AnchorLayeredLayoutProvider } from "../../src/layout/anchor_layout_provider.js";
import { applyPositionedOverrides } from "../../src/layout/positionedRouting.js";
import { computeBoundsWithRoutes } from "../../src/layout/nodeGeometry.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { getDisplayScene } from "../../src/render/display_scene.js";

test("Debug position and size overrides keep a label's full height inside the SVG viewBox", async () => {
  const design = parseVerilog("module top(input [7:0] ALPHA, output [7:0] LABEL); assign LABEL=ALPHA; endmodule");
  const { autoGraph } = await buildModuleWorkspace({ module: design.modules[0], moduleLibrary: design.modules,
    layoutProvider: new AnchorLayeredLayoutProvider() });
  const original = structuredClone(autoGraph);
  const nodePositions = new Map([["input:ALPHA", { x: 0, y: 0 }], ["output:LABEL", { x: 500, y: 0 }]]);
  const nodeSizes = new Map(autoGraph.nodes.map(node => [node.id, { width: node.width, height: 12 }]));
  const adjust = positions => buildAdjustedView(autoGraph, { nodePositions: positions, nodeSizes, createScene: createNetlistScene }).graph;
  const direct = adjust(nodePositions);
  assert.equal(direct.layoutStatus, "routed");
  assert.equal(direct.edges[0].showLabel, true);
  assert.equal(direct.nodes.find(node => node.id === "input:ALPHA").y, 0, "A negative label envelope does not move its node");
  assert.deepEqual(direct.wireRoutes[0].labelPoint, direct.edges[0].labelPoint);
  assert.ok(computeBoundsWithRoutes(direct.nodes, direct.edges, direct.wireRoutes).top < 0);
  assert.equal(direct.bounds.y, computeBoundsWithRoutes(direct.nodes, direct.edges, direct.wireRoutes).top);
  const svg = renderSchematicSvg(direct);
  const [x, y, width, height] = /viewBox="([^"]+)"/.exec(svg)[1].split(/\s+/).map(Number);
  const geometry = computeBoundsWithRoutes(direct.nodes, direct.edges, direct.wireRoutes);
  assert.ok(x <= geometry.left && y <= geometry.top && x + width >= geometry.right && y + height >= geometry.bottom);
  assert.match(svg, new RegExp(`<text class="wire-label"[^>]+ y="${direct.edges[0].labelPoint.y}"[^>]*>LABEL</text>`));

  const overrideDraft = new Map([["input:ALPHA", nodePositions.get("input:ALPHA")]]);
  adjust(overrideDraft);
  overrideDraft.set("output:LABEL", nodePositions.get("output:LABEL"));
  assert.deepEqual(adjust(overrideDraft), direct);
  assert.equal(applyPositionedOverrides(autoGraph), autoGraph);
  assert.deepEqual(autoGraph, original);
  assert.deepEqual([...nodePositions.values()].map(point => point.y), [0, 0]);
});

test("layout bounds honor label anchors and ignore hidden label coordinates", () => {
  const edge = { points: [{ x: 100, y: 40 }, { x: 120, y: 40 }], label: "LABEL", showLabel: true,
    labelPoint: { x: 119, y: 6 }, labelAnchor: "start" };
  const route = { segments: [], label: "LABEL", showLabel: true, labelPoint: { x: 101, y: 45 }, labelAnchor: "end" };
  const expected = {
    left: 43, right: 177, top: -7, bottom: 49, width: 134, height: 56
  };
  assert.deepEqual(computeBoundsWithRoutes([], [edge], [route]), expected);
  const withStringPoint = item => ({ ...item, labelPoint: { x: String(item.labelPoint.x), y: String(item.labelPoint.y) } });
  assert.deepEqual(computeBoundsWithRoutes([], [withStringPoint(edge)], [withStringPoint(route)]), expected);
  assert.deepEqual(computeBoundsWithRoutes([], [{ ...edge, showLabel: false }], [{ ...route, showLabel: false }]), {
    left: 100, right: 120, top: 40, bottom: 40, width: 20, height: 0
  });
});

test("wide wire glyphs fit the viewport while SVG and Canvas use the same placed baseline", async () => {
  const label = "W".repeat(128);
  const design = parseVerilog(`module top(input [7:0] ALPHA, output [7:0] ${label}); assign ${label}=ALPHA; endmodule`);
  const { autoGraph } = await buildModuleWorkspace({ module: design.modules[0], moduleLibrary: design.modules,
    layoutProvider: new AnchorLayeredLayoutProvider() });
  const nodePositions = new Map([["input:ALPHA", { x: 0, y: 0 }], [`output:${label}`, { x: 1000, y: 0 }]]);
  const nodeSizes = new Map(autoGraph.nodes.map(node => [node.id, { width: node.width, height: 12 }]));
  const { graph, scene } = buildAdjustedView(autoGraph, { nodePositions, nodeSizes, createScene: createNetlistScene });
  const edge = graph.edges[0], display = getDisplayScene(scene);
  assert.equal(graph.layoutStatus, "routed");
  assert.equal(edge.showLabel, true);
  assert.equal(edge.labelAnchor, "middle");
  assert.equal(graph.nodes.find(node => node.id === "input:ALPHA").x, 0, "A wide label cannot rebase unrelated world coordinates");
  const canvasWire = display.wireItems.find(wire => wire.label === label);
  assert.deepEqual(canvasWire?.labelPoint, edge.labelPoint);
  assert.deepEqual(display.bounds, scene.bounds);
  const geometry = computeBoundsWithRoutes(graph.nodes, graph.edges, graph.wireRoutes);
  assert.ok(geometry.left < 0, "Wide labels expand signed bounds to the left");
  assert.ok(display.bounds.x <= geometry.left && display.bounds.y <= geometry.top);
  assert.ok(display.bounds.x + display.bounds.width >= geometry.right && display.bounds.y + display.bounds.height >= geometry.bottom);
  assert.match(renderSchematicSvg(graph), new RegExp(`<text class="wire-label"[^>]* x="${edge.labelPoint.x}"`));
});
