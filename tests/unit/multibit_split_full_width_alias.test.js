import assert from "node:assert/strict";
import test from "node:test";
import { normalizeGraphAliases } from "../../src/analysis/aliasNormalizer.js";
import { findGraphNetEdges } from "../../src/domains/netlist/graph_object_refs.js";
import { measureNetlistGraph } from "../../src/domains/netlist/measure_graph.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { applyWorkspaceGraphTransforms, buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { createNetlistScene } from "../../src/domains/netlist/netlist_scene.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { MeasuredAnchorLayoutProvider } from "../../src/layout/measured_anchor_layout.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { getSceneSpatialIndex } from "../../src/render/scene_spatial_index.js";

const provider = new MeasuredAnchorLayoutProvider();

for (const { name, range, driver, source, rhs, width, workspace } of [
  { name: "primary input", range: "3:0", source: "input:a", rhs: "a", width: 4 },
  { name: "explicit full slice", range: "0:3", source: 'bus-port:["input","a"]', rhs: "a[0:3]", width: 4 },
  { name: "internal output", range: "3:0", driver: "wire [3:0] w; OP_BUF u(.A(a),.Y(w));",
    source: "cell:u", rhs: "w", width: 4 },
  { name: "compact primary input", range: "65536:0", source: "input:a", rhs: "a", width: 65537 },
  { name: "normalized workspace input", range: "3:0", source: 'bus-port:["input","a"]',
    rhs: "a[3:0]", width: 4, workspace: true }
]) {
  test(`full-width hidden aliases route through one physical carrier for ${name}`, async () => {
    const text = `module t(input [${range}] a, output [${range}] y,z);
      ${driver || ""} assign y=${rhs}; assign z=${rhs}; endmodule`;
    const module = parseVerilog(text).modules[0];
    const full = workspace ? buildWorkspaceGraph(module, { connectionMode: "bus" }) : buildSchematicGraph(module);
    const folded = workspace ? applyWorkspaceGraphTransforms(full) : normalizeGraphAliases(full, { showAliases: false });
    const original = structuredClone(folded);
    const graph = projectNetlistBuses(folded, full);
    const branches = graph.edges.filter(edge => edge.source === source);
    assert.deepEqual(branches.map(edge => edge.net).sort(), ["y", "z"]);
    assert.ok(branches.every(edge => edge.busWidth === width));
    assert.ok(!graph.nodes.some(node => node.busAdapter?.nodeId === source));
    if (workspace) assert.ok(branches.every(edge => !edge.sharedAliasCarrier));

    const positioned = await provider.layoutMeasured(measureNetlistGraph(graph));
    assert.equal(positioned.layoutStatus, "routed");
    assert.deepEqual(validateLayoutGraph(positioned), []);
    assert.equal(new Set(branches.map(edge => edge.routingNet)).size, 1);
    const display = createNetlistScene(positioned).readDisplayScene();
    const spatialIndex = getSceneSpatialIndex(display);
    const sourceNet = `${driver ? "w" : "a"}[${range}]`;
    for (const branch of branches) {
      assert.deepEqual(findGraphNetEdges(graph, branch.net).map(edge => edge.id), [branch.id]);
      assert.ok(branch.logicalEdgeIds.every(id => graph.busProjection.displayEdgeIds[id].includes(branch.id)));
      const exclusive = display.wireItems.filter(wire => wire.logicalEdgeIds.length === 1 && wire.logicalEdgeIds[0] === branch.id);
      assert.ok(exclusive.length, branch.net);
      assert.ok(exclusive.every(wire => wire.net === branch.net && wire.primaryEdgeId === branch.id));
      const opposite = branches.find(edge => edge !== branch);
      const aliasWires = display.indexes.wireItemsByNet.get(branch.net);
      assert.ok(aliasWires?.some(wire => exclusive.includes(wire)));
      assert.ok(!aliasWires.some(wire => wire.logicalEdgeIds.length === 1 && wire.logicalEdgeIds[0] === opposite.id));
      const [start, end] = exclusive[0].points;
      const hit = spatialIndex.hitTestPoint((start.x + end.x) / 2, (start.y + end.y) / 2, 1);
      assert.equal(hit.netName, branch.net);
      assert.equal(hit.edgeId, branch.id);
    }
    assert.ok(branches.every(edge => edge.sourceBusNet === sourceNet && edge.connectionLabel === `${edge.net}[${range}]`));
    assert.deepEqual(new Set(findGraphNetEdges(graph, sourceNet).map(edge => edge.id)), new Set(branches.map(edge => edge.id)));

    const reversed = projectNetlistBuses({ ...folded, nodes: folded.nodes.toReversed(), edges: folded.edges.toReversed() }, full);
    const projectedBranches = result => result.edges.filter(edge => edge.source === source)
      .map(edge => [edge.id, edge.routingNet]).sort();
    assert.deepEqual(projectedBranches(reversed), projectedBranches(graph));
    assert.deepEqual(folded, original);
  });
}
