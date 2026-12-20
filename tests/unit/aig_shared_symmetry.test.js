import assert from "node:assert/strict";
import test from "node:test";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { sharedAigCase, sharedBlif } from "../helpers/aig_symmetry_cases.js";

function checkGraph(fixture, order, normalizationVersion) {
  const text = sharedBlif(fixture, order);
  const { model } = importAigSource(text, { normalizationVersion });
  const lines = text.split("\n");
  const gates = new Map(fixture.gates.map(gate => [gate.id, gate]));
  const sources = new Map(model.provenance.map(ref => [ref.id, ref.nodeId]));
  assert.equal(model.normalizationVersion, normalizationVersion ?? 3);
  assert.equal(model.nodes.length, gates.size + 3);
  assert.equal(model.edges.length, 2 * gates.size + 1);
  assert.equal(sources.size, gates.size + 2);
  assert.equal(new Set(sources.values()).size, sources.size, "independent ANDs must survive");
  const nodes = new Map(model.nodes.map(node => [node.id, node]));
  const locate = ({ id, line, column }) => assert.equal(lines[line - 1].slice(column - 1).split(" ")[0], id);
  for (const node of model.nodes) {
    const [ref] = node.sourceRefs;
    locate(ref);
    if (node.kind === "po") assert.equal(ref.id, fixture.root);
    else assert.equal(sources.get(ref.id), node.id);
  }
  for (const edge of model.edges) {
    const [ref] = edge.sourceRefs;
    locate(ref);
    const target = nodes.get(edge.target);
    assert.equal(edge.id, edge.target + ":" + edge.slot);
    assert.equal(sources.get(ref.id), edge.source);
    assert.equal(ref.targetId, target.sourceRefs[0].id);
    const gate = gates.get(ref.targetId);
    const input = target.kind === "po" ? [fixture.root] : [gate.left, gate.right];
    assert.equal(input[ref.slot], ref.id);
    const inverted = target.kind !== "po" && gate.phase[ref.slot] === "0";
    assert.deepEqual([edge.inverted, ref.inverted, ref.sourceInverted], [inverted, inverted, inverted]);
    // Source slots track .names argument positions. Canonical slots follow
    // the normalized driver IDs, independent of the original operand order.
    assert.equal(edge.slot, input.map(id => sources.get(id)).sort().indexOf(edge.source));
  }
  const identity = ({ line, column, ...rest }) => rest;
  const row = item => ({ ...item, sourceRefs: item.sourceRefs.map(identity) });
  return { nodes: model.nodes.map(row), edges: model.edges.map(row), provenance: model.provenance.map(identity) };
}

function permuted(fixture, version) {
  const first = checkGraph(fixture, "forward", version);
  for (const order of ["reverse", "shuffle"]) assert.deepEqual(checkGraph(fixture, order, version), first);
  return first;
}

// Small, fully connected inputs must fit the existing work allowance.
for (const [kind, width, depth] of [
  ["cross", 16, 2], ["blocks", 32, 1], ["square", 16, 1], ["split", 32, 1], ["stride", 32, 3], ["mixed", 64, 1]
]) {
  test("shared BLIF preserves all bindings within budget for " + kind, () => {
    const fixture = sharedAigCase(kind, width, depth);
    permuted(fixture);
    permuted(fixture, 2);
  });
}

test("independent identical sinks use numeric order in v3 and raw order in v2", () => {
  const fixture = sharedAigCase("cross", 8, 2);
  const copies = Array.from({ length: 1200 }, (_, i) => "copy" + i);
  for (const id of copies) fixture.gates.push({ id, left: "b", right: "a", phase: "10" });
  const order = version => permuted(fixture, version).nodes.map(node => node.sourceRefs[0].id).filter(id => id.startsWith("copy"));
  assert.deepEqual(order(), copies);
  assert.deepEqual(order(2), [...copies].sort());
});

// Exact v2 ordering on small cases before the shared-branch optimization.
// Equal degrees and colors do not authorize exchanging a four-cycle with
// an eight-cycle. Changing the reduction partner also changes the code.
for (const [kind, depth, expected] of [
  ["split", 1, "4 5 6 0 7 2 1 3 12 13 9 14 15 8 11 10 18 19 16 17 21 20 22"],
  ["ring", 1, "2 1 0 4 6 3 7 5 9 10 15 12 8 11 14 13 16 17 19 18 21 20 22"],
  ["cross", 2, "0 1 2 3 4 5 6 7 10 11 12 8 9 13 14 15 16 18 19 20 22 21 23 17 24 25 26 27 28 29 30"],
  ["stride", 2, "2 3 5 4 6 1 0 7 13 9 10 12 14 11 8 15 17 20 16 21 23 22 19 18 25 24 26 27 28 29 30"],
  ["square", 1, "4 6 0 5 2 1 3 7 20 16 22 14 8 12 17 21 9 13 18 23 11 15 10 19 31 25 27 28 30 24 26 29 34 35 32 33 36 37 38"]
]) {
  test("shared BLIF keeps v2 source selection for " + kind, () => {
    const fixture = sharedAigCase(kind, 8, depth);
    if (kind === "stride") {
      fixture.gates[8].phase = "01";
      fixture.gates[15].phase = "10";
    }
    const { nodes } = permuted(fixture, 2);
    const ids = nodes.filter(n => n.kind === "and").map(n => n.sourceRefs[0].id);
    assert.deepEqual(ids, expected.split(" ").map(i => "v" + i));
  });
}
