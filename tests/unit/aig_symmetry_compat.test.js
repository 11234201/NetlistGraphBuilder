import assert from "node:assert/strict";
import test from "node:test";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { restoreAigView } from "../../src/domains/aig/aig_restore_view.js";

function tree(width, spelling) {
  function name(i) {
    if (spelling === "quote" && i === width) return 'p"0';
    if (spelling === "escape" && i === width) return "\\q";
    if (spelling === "escape" && i === width + 1) return "\\q!";
    return "p" + i;
  }
  const gates = [];
  for (let i = 1; i < width * 2; i++) {
    gates.push(i < width ? [name(i), name(i * 2), name(i * 2 + 1)] : [name(i), "a", "b"]);
  }
  return gates;
}

function blif(gates, output = "p1") {
  return [".model sym", ".inputs a b", ".outputs " + output,
    ...gates.map(([id, a, b]) => ".names " + a + " " + b + " " + id + "\n11 1"), ".end"].join("\n");
}

function dot(gates) {
  return ["digraph {", "edge[dir=back];", "a[shape=triangle]; b[shape=triangle];", "o[shape=invtriangle];",
    ...gates.map(([id]) => id + ";"), "o -> p1;",
    ...gates.map(([id, a, b]) => id + " -> " + a + "; " + id + " -> " + b + ";"), "}"].join("\n");
}

function identity(model) {
  return {
    nodes: model.nodes.map(n => [n.id, n.sourceRefs[0].id]),
    edges: model.edges.map(({ id, source, target, slot, inverted, sourceRefs: [ref] }) =>
      [id, source, target, slot, inverted, ref.id, ref.targetId, ref.slot])
  };
}

// Captured from 342804f0. v1 takes the first structural minimum in its
// traversal. v2 resolves ties by source, with raw-name order for direct twins.
function checkSmall(model, names, swapped, output = "p1") {
  const { nodes, edges } = identity(model);
  const signals = ["a", "b", ...names];
  assert.deepEqual(nodes, [...signals.map((name, i) => ["n" + (i + 1), name]), ["po0", output]]);
  const expected = [];
  for (let target = 3; target <= 9; target++) {
    for (const slot of [0, 1]) {
      const source = (target < 7 ? 1 : 3 + (target - 7) * 2) + slot;
      const original = swapped && target >= 8 ? 1 - slot : slot;
      expected.push(["n" + target + ":" + slot, "n" + source, "n" + target, slot, false,
        signals[source - 1], signals[target - 1], original]);
    }
  }
  expected.push(["po0:0", "n9", "po0", 0, false, "p1", output, 0]);
  assert.deepEqual(edges, expected);
}

test("ABC DOT and legacy BLIF preserve v1 symmetric IDs and original source slots", () => {
  const forward = tree(4);
  const reverse = forward.toReversed();
  for (const [format, output] of [[dot, "o"], [blif, "p1"]]) {
    const load = gates => importAigSource(format(gates), { normalizationVersion: 1 }).model;
    const original = load(forward), reversed = load(reverse);
    assert.equal(original.normalizationVersion, 1);
    assert.equal(reversed.normalizationVersion, 1);
    checkSmall(original, ["p4", "p5", "p6", "p7", "p2", "p3", "p1"], false, output);
    checkSmall(reversed, ["p6", "p7", "p5", "p4", "p3", "p2", "p1"], true, output);
  }
  const imported = importAigSource(blif(reverse), { normalizationVersion: 2 });
  const view = restoreAigView({ model: imported }, { normalizationVersion: 1, selectedId: "n8:0",
    focus: { focusedRootNodeIds: ["n3"], showPath: { enabled: true, starts: ["n3"], ends: ["po0"] } } });
  assert.equal(view.selectedId, "n7:1");
  assert.deepEqual(view.focus.focusedRootNodeIds, ["n5"]);
  assert.deepEqual(view.focus.showPath.starts, ["n5"]);
});

test("BLIF v2 preserves small symmetric identities when raw and JSON-escaped order disagree", () => {
  for (const [spelling, names, swapped] of [
    ["plain", ["p4", "p5", "p6", "p7", "p2", "p3", "p1"], false],
    ["quote", ["p6", "p7", "p5", 'p"0', "p3", "p2", "p1"], true],
    ["escape", ["\\q", "\\q!", "p6", "p7", "p2", "p3", "p1"], false]
  ]) {
    const gates = tree(4, spelling);
    for (const rows of [gates, gates.toReversed()]) {
      const { model } = importAigSource(blif(rows), { normalizationVersion: 2 });
      assert.equal(model.normalizationVersion, 2);
      checkSmall(model, names, swapped);
    }
  }
});

test("a 66-node ABC DOT tree imports repeatedly with its v1 identity policy", () => {
  const source = dot(tree(32));
  const { model } = importAigSource(source);
  assert.equal(model.normalizationVersion, 1);
  assert.equal(model.nodes.length, 66);
  assert.equal(model.edges.length, 127);
  assert.deepEqual(identity(importAigSource(source).model), identity(model));
});

for (const spelling of ["quote", "escape"]) {
  test("a 66-node BLIF tree with " + spelling + " names keeps v2 source and slot identity under permutation", () => {
    const gates = tree(32, spelling);
    const { model } = importAigSource(blif(gates), { normalizationVersion: 2 });
    assert.equal(model.normalizationVersion, 2);
    assert.equal(model.nodes.length, 66);
    assert.equal(model.edges.length, 127);
    assert.deepEqual(identity(importAigSource(blif(gates.toReversed()), { normalizationVersion: 2 }).model), identity(model));
  });
}

test("eight isomorphic BLIF components preserve both slots fed by the same AND", () => {
  const gates = [];
  for (let i = 8; i < 16; i++) gates.push(["m" + i, "a", "b"], ["p" + i, "m" + i, "m" + i]);
  const { model } = importAigSource(blif(gates, "a"));
  assert.equal(model.nodes.length, 19);
  assert.equal(model.edges.length, 33);
  for (let i = 8; i < 16; i++) {
    const edges = model.edges.filter(e => e.sourceRefs[0].targetId === "p" + i);
    assert.deepEqual(edges.map(e => [e.slot, e.sourceRefs[0].slot]), [[0, 0], [1, 1]]);
    assert.equal(edges[0].source, edges[1].source);
  }
  assert.deepEqual(identity(importAigSource(blif(gates.toReversed(), "a")).model), identity(model));
});
