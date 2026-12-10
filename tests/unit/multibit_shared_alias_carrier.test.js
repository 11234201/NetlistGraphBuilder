import assert from "node:assert/strict";
import test from "node:test";
import { measureNetlistGraph } from "../../src/domains/netlist/measure_graph.js";
import { applyWorkspaceGraphTransforms, buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { createNetlistScene } from "../../src/domains/netlist/netlist_scene.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { MeasuredAnchorLayoutProvider } from "../../src/layout/measured_anchor_layout.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { getSceneSpatialIndex } from "../../src/render/scene_spatial_index.js";

const provider = new MeasuredAnchorLayoutProvider();

for (const options of [
  { name: "whole input", sourceSpan: "a[3:0]" },
  { name: "compact input", range: "65536:0", sourceSpan: "a[65536:0]" },
  { name: "whole internal output", driver: true, sourceSpan: "w[3:0]" },
  { name: "shared Split bit", suffix: "[0]", output: "", sourceSpan: "a[0]" },
  { name: "shared Split slice", suffix: "[1:0]", output: "[1:0]", sourceSpan: "a[1:0]", suffixOnNet: "[1:0]" },
  { name: "shared internal Split bit", driver: true, suffix: "[0]", output: "", sourceSpan: "w[0]" },
  { name: "concatenated Split output", output: "[1:0]", rhs: "k[1:0]", split: true, sourceSpan: "k[1:0]", suffixOnNet: "[1:0]",
    driver: "wire [1:0] w,k; OP_BUF u(.A(a),.Y({w,k}));" },
  { name: "reversed Split output", output: "[1:0]", rhs: "w[2:1]", split: true, sourceSpan: "w[1:2]", suffixOnNet: "[0:1]",
    driver: "wire [3:0] w; OP_BUF u(.A(a),.Y({w[0],w[1],w[2],w[3]}));" },
  { name: "proven compact slice", range: "65536:0", suffix: "[1:0]", output: "[1:0]", sourceSpan: "a[1:0]" },
  { name: "escaped internal output", sourceSpan: "w.name[3:0]", sourceLabel: String.raw`\w.name [3:0]`, rhs: String.raw`\w.name `,
    driver: String.raw`wire [3:0] \w.name ; OP_BUF u(.A(a),.Y(\w.name ));` },
  { name: "escaped compact slice", range: "65536:0", sourceName: String.raw`\a.name `, output: "[1:0]", split: true,
    rhs: String.raw`\a.name [1:0]`, sourceSpan: "a.name[1:0]", sourceLabel: String.raw`\a.name [1:0]` }
]) {
  test(`normalized ${options.name} keeps alias branch selection and shared source distinct`, async () => {
    const { range = "3:0", driver, output = `[${range}]`, suffix = "", suffixOnNet = "", sourceSpan } = options;
    const rhs = options.rhs || (driver ? "w" : "a") + suffix;
    const module = parseVerilog(`module t(input [${range}] ${options.sourceName || "a"}, output ${output} y,z);
      ${driver === true ? "wire [3:0] w; OP_BUF u(.A(a),.Y(w));" : driver || ""}
      assign y=${rhs}; assign z=${rhs}; endmodule`).modules[0];
    const full = buildWorkspaceGraph(module, { connectionMode: "bus" });
    const visible = applyWorkspaceGraphTransforms(full, { useFanoutHubs: false });
    const before = structuredClone(visible);
    const graph = projectNetlistBuses(visible, full);
    const names = [`y${suffixOnNet}`, `z${suffixOnNet}`];
    const branches = graph.edges.filter(edge => names.includes(edge.net));
    assert.equal(branches.length, 2);
    if (options.sourceLabel) assert.ok(branches.every(edge => edge.label === options.sourceLabel),
      JSON.stringify(branches.map(edge => edge.label)));
    assert.equal(new Set(branches.map(edge => edge.routingNet)).size, 1);
    assert.equal(graph.nodes.filter(node => node.gateKind === "split").length, Number(Boolean(suffix || options.split)));
    const positioned = await provider.layoutMeasured(measureNetlistGraph(graph));
    assert.equal(positioned.layoutStatus, "routed");
    assert.deepEqual(validateLayoutGraph(positioned), []);
    const scene = createNetlistScene(positioned).readDisplayScene();
    const index = getSceneSpatialIndex(scene);
    const hit = (wire, fraction = 0.5) => {
      const [a, b] = wire.points;
      return index.hitTestPoint(a.x + (b.x - a.x) * fraction, a.y + (b.y - a.y) * fraction, 1);
    };
    for (const branch of branches) {
      const exclusive = scene.wireItems.filter(wire => wire.logicalEdgeIds.length === 1 && wire.logicalEdgeIds[0] === branch.id);
      assert.ok(exclusive.length, branch.net);
      const selected = hit(exclusive[0]);
      assert.equal(selected.netName, branch.net);
      assert.equal(selected.edgeId, branch.id);
      const opposite = branches.find(edge => edge !== branch);
      const aliasWires = scene.indexes.wireItemsByNet.get(branch.net);
      assert.ok(aliasWires?.some(wire => exclusive.includes(wire)));
      assert.ok(!aliasWires.some(wire => wire.logicalEdgeIds.length === 1 && wire.logicalEdgeIds[0] === opposite.id));
    }
    const shared = scene.wireItems.find(wire => branches.every(branch => wire.logicalEdgeIds.includes(branch.id)));
    assert.ok(shared);
    assert.equal(shared.selectionNet, sourceSpan);
    assert.ok(scene.indexes.wireItemsByNet.get(sourceSpan).includes(shared));
    // The short common stub can start inside the source pin's hit radius.
    assert.ok([0.1, 0.5, 0.9].some(fraction => hit(shared, fraction)?.netName === sourceSpan));
    assert.ok(branches.every(branch => branch.sourceBusNet === sourceSpan));
    const reversed = projectNetlistBuses({ ...visible, nodes: visible.nodes.toReversed(), edges: visible.edges.toReversed() }, full);
    const carriers = result => result.edges.filter(edge => names.includes(edge.net)).map(edge =>
      [edge.id, edge.routingNet, edge.sourceBusNet]).sort();
    assert.deepEqual(carriers(reversed), carriers(graph));
    assert.deepEqual(visible, before);
  });
}

test("ambiguous or incomplete output facts do not name a Split's shared source range", () => {
  const module = parseVerilog(`module t(input [3:0] a, output [1:0] y,z);
    wire [1:0] w,k; OP_BUF u(.A(a),.Y({w,k}));
    assign y=k[1:0]; assign z=k[1:0]; endmodule`).modules[0];
  const full = buildWorkspaceGraph(module, { connectionMode: "bus" });
  const visible = applyWorkspaceGraphTransforms(full, { useFanoutHubs: false });
  const facts = full.signalConnections;
  const k = facts.drivers.find(record => record.endpoint.nodeId === "cell:u" && record.signalId === facts.signalIds.k);
  const remaining = facts.drivers.filter(record => record !== k);
  const left = { ...k, right: k.left, source: { ...k.source, right: k.source.left } };
  const right = { ...k, left: k.right, source: { ...k.source, left: k.source.right } };
  const cases = [
    { name: "mixed signals", records: [left, { ...right, signalId: facts.signalIds.w }] },
    { name: "missing position", records: [left] },
    { name: "noncontiguous signal", records: [left, { ...right, left: 3, right: 3 }] },
    { name: "overlapping coverage", records: [left, right, { ...left }] }
  ];
  for (const { name, records } of cases) {
    const input = { ...full, signalConnections: { ...facts, drivers: [...remaining, ...records] } };
    const graph = projectNetlistBuses(visible, input);
    const branches = graph.edges.filter(edge => ["y[1:0]", "z[1:0]"].includes(edge.net));
    assert.equal(branches.length, 2, name);
    assert.ok(branches.every(edge => edge.sharedAliasCarrier && !edge.sourceBusNet), name);
  }
});
