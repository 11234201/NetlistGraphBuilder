import test from "node:test";
import assert from "node:assert/strict";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { createNetlistReconvergenceScope } from "../../src/domains/netlist/reconvergence_scope.js";
import { createNetlistStructureIndex, analyzeNetlistReconvergence } from "../../src/domains/netlist/reconvergence_analysis.js";
import { readReconvergenceDetail } from "../../src/analysis/reconvergence.js";
import { normalizeStructurePolicy } from "../../src/analysis/structure_policy.js";

function diamond(driver) {
  const design = parseVerilog(`module top(input s, output z);
    wire t,p,q;
    ${driver}
    BUF b1(.A(t),.Y(p)); INV b2(.A(t),.Y(q)); NAND2 m(.A(p),.B(q),.Y(z));
  endmodule`);
  const graph = buildWorkspaceGraph(design.modules[0]);
  return createNetlistReconvergenceScope(graph, graph).model;
}

test("a combinational cycle cannot suppress a provable diamond in its fanout", () => {
  const model = diamond(`wire u,v;
    BUF c1(.A(v),.Y(u)); INV c2(.A(u),.Y(v)); NAND2 first(.A(s),.B(v),.Y(t));`);
  const before = structuredClone(model);
  const index = createNetlistStructureIndex(model);
  const { reconvergence } = analyzeNetlistReconvergence(index);
  assert.equal(reconvergence.status, "partial");
  assert.deepEqual(reconvergence.reasons, ["combinational-cycle"]);
  assert.equal(reconvergence.results.length, 1);
  const [match] = reconvergence.results;
  assert.equal(match.stemId, 'driver:["cell:first","Y"]');
  assert.equal(match.mergeId, "cell:m");
  assert.deepEqual(match.paths.map(path => path.depth), [2, 2]);
  const detail = readReconvergenceDetail(index, match, normalizeStructurePolicy());
  assert.equal(detail.status, "complete");
  assert.ok(detail.nodeIds.includes("cell:b1") && detail.nodeIds.includes("cell:b2"));
  assert.ok(!index.nodes.some(node => /cell:c[12]/.test(node.id)));
  const reversed = createNetlistStructureIndex({ ...model, nodes: model.nodes.toReversed(), edges: model.edges.toReversed() });
  assert.deepEqual(analyzeNetlistReconvergence(reversed).reconvergence, reconvergence);
  assert.deepEqual(analyzeNetlistReconvergence(index, { reconvergenceWork: 1 }).reconvergence.reasons,
    ["combinational-cycle", "work-limit"]);
  assert.deepEqual(model, before);
});

test("register feedback stops at D and permits a fresh reconvergence at Q", () => {
  for (const input of ["z", "t"]) {
    const model = diamond(`DFF first(.D(${input}),.CLK(s),.Q(t));`);
    const report = analyzeNetlistReconvergence(createNetlistStructureIndex(model)).reconvergence;
    assert.equal(report.status, "complete");
    assert.deepEqual(report.results.map(match => [match.stemId, match.mergeId]), [['driver:["cell:first","Q"]', "cell:m"]]);
  }
});

test("deep cycles and a separate self-loop retain the acyclic chain between them without recursion", () => {
  const count = 20000;
  const nodes = Array.from({ length: count + 3 }, (_, i) => ({ id: String(i), role: "gate" }));
  const edges = nodes.slice(1).map((node, i) => ({ id: "e" + i, source: String(i), target: node.id }));
  edges.push({ id: "back", source: String(count - 1), target: "0" },
    { id: "loop", source: nodes.at(-1).id, target: nodes.at(-1).id });
  const index = createNetlistStructureIndex({ nodes, edges });
  assert.deepEqual(index.reasons, ["combinational-cycle"]);
  assert.deepEqual(index.nodes.map(node => [node.id, node.level]), [[String(count), 0], [String(count + 1), 1]]);
  assert.equal(index.edges.length, 1);
  assert.deepEqual(analyzeNetlistReconvergence(index).reconvergence.results, []);
});
