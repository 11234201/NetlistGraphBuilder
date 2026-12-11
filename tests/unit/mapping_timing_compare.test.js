import assert from "node:assert/strict";
import test from "node:test";
import { compareSnapshotPathSlack } from "../../src/domains/netlist/mapping_timing_compare.js";
const scope = revision => ({ designId: "chip", sourceRevision: revision, moduleName: "child", rootModuleName: "top", occurrencePath: ["u/0"] });
const timing = (revision, slacks) => ({ unit: "ns", providerBinding: { ...scope(revision), staRunId: "sta-" + revision,
  corner: "slow", mode: "functional", unit: "ps" }, paths: slacks.map(slack => ({ slack })) });
test("worst path slack compares converted ns while preserving each revision's distinct STA run", () => {
  const a = timing(1, [-.1, -.2]), b = timing(2, [-.05, .01]), before = JSON.stringify([a, b]);
  const result = compareSnapshotPathSlack(a, b, scope(1), scope(2));
  assert.equal(result.left, -.2); assert.equal(result.right, -.05); assert.ok(Math.abs(result.delta - .15) < 1e-10);
  assert.equal(result.unit, "ns"); assert.ok(Object.isFrozen(result)); assert.equal(JSON.stringify([a, b]), before);
});
test("missing, stale, wrong revision/root/occurrence and mismatched STA contexts never produce a delta", () => {
  const a = timing(1, [-.1]);
  for (const b of [null, { ...timing(2, [0]), allowCriticalHighlight: false }, timing(3, [0]),
    ...[{ corner: "fast" }, { mode: "test" }, { unit: "ns" }, { rootModuleName: "other" }, { occurrencePath: ["u", "0"] }]
      .map(change => ({ ...timing(2, [0]), providerBinding: { ...timing(2, [0]).providerBinding, ...change } })), timing(2, [NaN])]) {
    const result = compareSnapshotPathSlack(a, b, scope(1), scope(2)); assert.equal(result.comparable, false); assert.equal(result.delta, undefined);
  }
});
