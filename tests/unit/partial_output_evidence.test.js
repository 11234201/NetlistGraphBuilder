import assert from "node:assert/strict";
import test from "node:test";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

function build(statements, options = {}) {
  const { modules } = parseVerilog(`module top(input x, output [4:7] y);
    wire t; ${statements.join(" ")} endmodule`);
  return buildWorkspaceGraph(modules[0], { moduleLibrary: modules, ...options });
}

test("isolated output loads retain source IDs, bit order and reads before alias folding", () => {
  const statements = ["assign y[5]=x;", "assign t=y[6];"];
  const reference = build(statements);
  const [fact] = reference.partialOutputLoads;
  assert.equal(fact.signalId, "y");
  assert.deepEqual(fact.members.map(member => member.bitIndex), [4, 5, 6, 7]);
  assert.deepEqual(fact.members.filter(member => member.sourceId).map(member => member.bitIndex), [4, 7]);
  for (const { bitIndex, nodeId, sourceId } of fact.members) {
    const port = reference.nodes.find(node => node.id === nodeId);
    assert.equal(port.ref.name, `y[${bitIndex}]`);
    if (!sourceId) continue;
    assert.equal(reference.nodes.find(node => node.id === sourceId).kind, "implicit");
    assert.ok(reference.edges.some(edge => edge.source === sourceId && edge.target === nodeId));
  }
  for (const showAliases of [false, true]) {
    const reordered = build(statements.toReversed(), { showAliases });
    assert.deepEqual(reordered.partialOutputLoads, reference.partialOutputLoads);
  }
});

test("unprovable and truncated reads cannot certify an isolated output load", () => {
  const drive = "assign y[5]=x;";
  for (const read of ["assign t=y;", "assign t=y[N];", "assign t=unknown(y[7]);"]) {
    assert.equal(build([drive, read]).partialOutputLoads, undefined, read);
  }
  assert.equal(build([drive], { maximumMaterializedBits: 0 }).partialOutputLoads, undefined);
  assert.equal(build([drive], { preserveLegacyProjection: true }).partialOutputLoads, undefined);
});
