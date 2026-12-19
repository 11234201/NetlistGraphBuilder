import assert from "node:assert/strict";
import test from "node:test";
import { auditHierarchy, selectHierarchyPairs } from "../../tools/large_hierarchy_targets.mjs";

const entry = { topModule: "top", hierarchical: true, sha256: "a".repeat(64), expectedMinCells: 900000 };
const metadata = { top: "top", sha256: entry.sha256, expanded_cells: 1020000 };
const definitions = [
  { name: "top", leaf_count: 0, child_count: 20 },
  { name: "mid", leaf_count: 0, child_count: 999 },
  { name: "leaf", leaf_count: 102, child_count: 0 },
  { name: "unused", leaf_count: 1, child_count: 0 }
];
const groups = [
  { module: "top", type: "leaf", child: "leaf", n: 10 },
  { module: "top", type: "mid", child: "mid", n: 10 },
  { module: "mid", type: "leaf", child: "leaf", n: 999 },
  { module: "leaf", type: "AND2_X1", child: null, n: 100 },
  { module: "leaf", type: "fakeram45_512x64", child: null, n: 1 },
  { module: "leaf", type: "CUSTOM_X1", child: null, n: 1 },
  { module: "unused", type: "AND2_X1", child: null, n: 1 }
];

test("million-cell audit counts shared definitions at every depth and excludes macros and unknown types", () => {
  const result = auditHierarchy(entry, metadata, definitions, groups);
  assert.deepEqual(result, { moduleCount: 3, expandedCells: 1020000, standardCells: 1000000,
    macroCells: 10000, unknownCells: 10000, byType: { AND2_X1: 1000000, fakeram45_512x64: 10000, CUSTOM_X1: 10000 } });
  assert.deepEqual(auditHierarchy(entry, metadata, [...definitions].reverse(), [...groups].reverse()), result);
  const fewer = groups.map(row => row.module === "leaf" && row.n === 100 ? { ...row, n: 99 } : row);
  fewer.push({ module: "leaf", type: "fakeram45_32x32", child: null, n: 1 });
  assert.throws(() => auditHierarchy(entry, metadata, definitions, fewer), { code: "corpus.insufficient-standard-cells" });
});

test("million-cell audit rejects a stale index, contradictory counts and invalid hierarchy", () => {
  const invalid = { code: "corpus.index-mismatch" };
  for (const patch of [{ sha256: "b".repeat(64) }, { top: "mid" }, { expanded_cells: 1000000 }])
    assert.throws(() => auditHierarchy(entry, { ...metadata, ...patch }, definitions, groups), invalid);
  for (const patch of [{ n: 998 }, { n: 0 }, { child: "top", type: "top" },
    { child: "missing", type: "missing" }, { child: null }]) {
    const changed = groups.map(row => row.module === "mid" ? { ...row, ...patch } : row);
    assert.throws(() => auditHierarchy(entry, metadata, definitions, changed), invalid);
  }
});

test("manual comparison uses real sibling paths with a common output and keeps slash-bearing names intact", () => {
  const top = Object.freeze([
    { name: "u/a", child: "alu", leaf_count: 4, child_count: 0 },
    { name: "b", child: "alu", leaf_count: 4, child_count: 0 },
    { name: "p", child: "branch", leaf_count: 0, child_count: 2 },
    { name: "unused1", child: "noOutput", leaf_count: 50, child_count: 0 },
    { name: "unused2", child: "noOutput", leaf_count: 50, child_count: 0 }
  ]);
  const nested = ["x", "y"].map(name => ({ name, child: "leaf", leaf_count: 12, child_count: 0 }));
  const directory = name => name === "top" ? top : nested;
  const output = name => name === "noOutput" ? null : { cell: name + "_gate", pin: "ZN" };
  const pair = selectHierarchyPairs("top", directory, output);
  assert.deepEqual(pair.left, { moduleName: "alu", occurrencePath: ["u/a"] });
  assert.deepEqual(pair.right, { moduleName: "alu", occurrencePath: ["b"] });
  assert.equal(pair.cell, "alu_gate");
  assert.deepEqual(pair.deep.parent, { moduleName: "branch", occurrencePath: ["p"] });
  assert.deepEqual(pair.deep.left, { moduleName: "leaf", occurrencePath: ["p", "x"] });
  assert.deepEqual(pair.deep.right, { moduleName: "leaf", occurrencePath: ["p", "y"] });
  assert.equal(pair.deep.cell, "leaf_gate");
  const unavailable = { code: "corpus.targets-unavailable" };
  assert.throws(() => selectHierarchyPairs("top", directory, () => null), unavailable);
  assert.throws(() => selectHierarchyPairs("top", name => name === "top" ? top : nested.slice(0, 1), output), unavailable);
});
