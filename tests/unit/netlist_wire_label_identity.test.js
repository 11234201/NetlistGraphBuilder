import assert from "node:assert/strict";
import test from "node:test";
import { createHierarchyOverview } from "../../src/domains/netlist/hierarchy_overview.js";
import { measureNetlistGraph } from "../../src/domains/netlist/measure_graph.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { applyWorkspaceGraphTransforms, buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { createNetlistScene } from "../../src/domains/netlist/netlist_scene.js";
import { MeasuredAnchorLayoutProvider } from "../../src/layout/measured_anchor_layout.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { getSceneSpatialIndex } from "../../src/render/scene_spatial_index.js";

const provider = new MeasuredAnchorLayoutProvider();

async function positionedScene(source, project) {
  const { modules } = parseVerilog(source);
  const full = buildWorkspaceGraph(modules.at(-1), { moduleLibrary: modules, connectionMode: "bus" });
  const graph = project(full, modules);
  const positioned = await provider.layoutMeasured(measureNetlistGraph(graph));
  assert.equal(positioned.layoutStatus, "routed");
  assert.deepEqual(validateLayoutGraph(positioned), []);
  const before = structuredClone(positioned);
  const svgScene = createNetlistScene(positioned);
  const display = svgScene.readDisplayScene();
  assert.deepEqual(positioned, before);
  return { positioned, display, svgScene };
}

function buses(full) {
  return projectNetlistBuses(applyWorkspaceGraphTransforms(full, { useFanoutHubs: false }), full);
}

test("Split labels keep the measured destination range and select its branch", async () => {
  const { positioned, display, svgScene } = await positionedScene(`
    module t(input [3:0] a, output [3:0] y,z);
      assign y={a[1:0],a[1:0]}; assign z={a[1:0],a[1:0]};
    endmodule`, buses);
  const route = positioned.wireRoutes.find(route => route.logicalEdgeIds.length === 4);
  assert.ok(route);
  assert.equal(route.showLabel, true);
  const owner = positioned.edges.find(edge => edge.net === route.net && edge.label === route.label);
  const items = display.wireItems.filter(wire => wire.logicalEdgeIds.some(id => route.logicalEdgeIds.includes(id)));
  const labeled = items.filter(wire => wire.showLabel);
  assert.equal(labeled.length, 1);
  const [wire] = labeled;
  assert.equal(wire.label, owner.label);
  assert.equal(wire.selectionNet, owner.net);
  assert.deepEqual(wire.logicalEdgeIds, [owner.id]);
  assert.deepEqual(wire.labelPoint, route.labelPoint);
  const index = display.wireItems.indexOf(wire);
  const svgWire = svgScene.readEdges(index, index + 1)[0];
  const label = svgWire.children.find(primitive => primitive.attributes.class === "wire-label");
  assert.deepEqual(wire.paintSpec, svgWire);
  assert.equal(label.children[0].value, owner.label);
  assert.equal(label.attributes["data-wire-hit-net"], owner.net);
  assert.equal(label.attributes["data-wire-hit-edge-id"], owner.id);
  assert.equal(svgWire.attributes["data-edge-id"], owner.id);
  assert.equal(display.indexes.wireItemsByNet.get(owner.net).includes(wire), true);
});

test("whole carrier labels retain source identity and respect hidden placement", async () => {
  const { positioned, display } = await positionedScene(`
    module t(input [3:0] a, output [3:0] y,z);
      assign y=a; assign z=a;
    endmodule`, buses);
  const [route] = positioned.wireRoutes;
  const label = display.wireItems.find(wire => wire.showLabel);
  assert.equal(label.label, "a[3:0]");
  assert.deepEqual(label.labelPoint, route.labelPoint);
  assert.equal(label.paintSpec.children.find(item => item.attributes.class === "wire-label").attributes["data-wire-hit-net"], "a[3:0]");
  const withoutLabel = createNetlistScene({ ...positioned, wireRoutes: [{ ...route, showLabel: false }] }).readDisplayScene();
  assert.ok(withoutLabel.wireItems.every(wire => !wire.showLabel));
});

test("a partly shared Overview wire selects a member of its own segment", async () => {
  const { positioned, display } = await positionedScene(`
    module producer(output X); endmodule
    module consumer(input I); endmodule
    module top(output y,z);
      producer a(.X(y)); consumer by(.I(y)); consumer bz(.I(z)); assign z=y;
    endmodule`, (graph, moduleLibrary) => createHierarchyOverview(graph, { moduleLibrary }));
  const route = positioned.wireRoutes.find(route => route.logicalEdgeIds.length === 4);
  assert.ok(route);
  const segment = route.segments.find(segment => segment.logicalEdgeIds.length > 1 &&
    !segment.logicalEdgeIds.includes(route.net));
  assert.ok(segment);
  const wire = display.wireItems.find(wire => wire.id === segment.id);
  assert.ok(wire.logicalEdgeIds.includes(wire.selectionNet));
  assert.equal(wire.selectionNet, wire.primaryEdgeId);
  assert.ok(!display.indexes.wireItemsByNet.get(route.net).includes(wire));
  const point = { x: (segment.start.x + segment.end.x) / 2, y: (segment.start.y + segment.end.y) / 2 };
  const hit = getSceneSpatialIndex(display).hitTestPoint(point.x, point.y, 1);
  assert.equal(hit.netName, wire.selectionNet);
  assert.equal(hit.edgeId, wire.primaryEdgeId);
  assert.equal(wire.paintSpec.attributes["data-net"], wire.selectionNet);
});
