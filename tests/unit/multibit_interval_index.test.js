import assert from "node:assert/strict";
import test from "node:test";
import { createSignalIntervalIndex, normalizeSignalIntervalPolicy, SIGNAL_INTERVAL_POLICY } from "../../src/netlist/signal_interval_index.js";

const range = (signalId, left, right = left) => ({ signalId, left, right });
const terminal = (id, signalId, left, right = left, source) => ({ id, ...range(signalId, left, right), ...(source ? { source } : {}) });
const alias = (id, lhs, rhs) => ({ id, lhs, rhs });
const segments = result => result.segments.map(({ left, right, count, recordIds }) => ({ left, right, count, recordIds }));

test("disjoint drivers stay independent and overlap diagnostics identify only the intersection", () => {
  const index = createSignalIntervalIndex({ drivers: [terminal("upper", "n", 7, 2), terminal("lower", "n", 3, 0)] });
  const result = index.queryDirect(range("n", 7, 0));
  assert.deepEqual(segments(result), [
    { left: 7, right: 4, count: 1, recordIds: ["upper"] },
    { left: 3, right: 2, count: 2, recordIds: ["lower", "upper"] },
    { left: 1, right: 0, count: 1, recordIds: ["lower"] }
  ]);
  assert.equal(result.partial, false);
  assert.deepEqual(segments(index.findConflicts(range("n", 7, 0))), [{ left: 3, right: 2, count: 2, recordIds: ["lower", "upper"] }]);
  const separate = createSignalIntervalIndex({ drivers: [terminal("a", "n", 7, 4), terminal("b", "n", 3, 0)] });
  assert.deepEqual(separate.findConflicts(range("n", 7, 0)).segments, []);
  assert.equal(index.queryDirect(range("n", 3)).segments[0].driverCount, 2);
});

test("equal and opposite range directions preserve positional mapping in both query directions", () => {
  const input = {
    drivers: [terminal("source", "a", 7, 0)],
    loads: [terminal("load", "y", 11, 8)],
    aliases: [alias("slice", range("y", 11, 8), range("a", 2, 5))]
  };
  const index = createSignalIntervalIndex(input);
  const backward = index.queryDrivers(range("y", 10, 9));
  assert.deepEqual(backward.matches, [{ recordId: "source", endpoint: "source", requested: { left: 10, right: 9 },
    source: range("a", 3, 4), aliasIds: ["slice"] }]);
  const forward = index.queryLoads(range("a", 3, 4));
  assert.deepEqual(forward.matches, [{ recordId: "load", endpoint: "load", requested: { left: 3, right: 4 },
    source: range("y", 10, 9), aliasIds: ["slice"] }]);
  assert.equal(forward.segments[0].loadCount, 1);
  assert.deepEqual(index.queryDirect(range("a", 0, 7)).matches[0].source, range("a", 0, 7));
  assert.deepEqual(index.queryDirect(range("y", 11, 8)).matches, []);
  assert.equal(index.queryDirect(range("y", 11, 8)).segments[0].count, 0);
});

test("physical endpoint coordinates survive net aliases and source range reversal", () => {
  const index = createSignalIntervalIndex({
    drivers: [terminal("u.Y", "a", 7, 0, range("pin:u.Y", 16, 23))],
    aliases: [alias("reverse", range("y", 7, 0), range("a", 0, 7))]
  });
  assert.deepEqual(index.queryDrivers(range("y", 7, 0)).matches[0].source, range("pin:u.Y", 23, 16));
  assert.deepEqual(index.queryDrivers(range("y", 6, 5)).matches[0].source, range("pin:u.Y", 22, 21));
});

test("diamond aliases deduplicate the same physical source but differing lane offsets remain distinct", () => {
  const common = { drivers: [terminal("d", "source", 7, 0)] };
  const diamond = createSignalIntervalIndex({ ...common, aliases: [
    alias("left", range("out", 3, 0), range("a", 3, 0)),
    alias("right", range("out", 3, 0), range("b", 3, 0)),
    alias("a-source", range("a", 3, 0), range("source", 3, 0)),
    alias("b-source", range("b", 3, 0), range("source", 3, 0))
  ] });
  const single = diamond.queryDrivers(range("out", 3, 0));
  assert.equal(single.matches.length, 1);
  assert.equal(single.segments[0].driverCount, 1);
  assert.equal(single.partial, false);
  const shifted = createSignalIntervalIndex({ ...common, aliases: [
    alias("same", range("out", 3, 0), range("source", 3, 0)),
    alias("shift", range("out", 3, 0), range("source", 4, 1))
  ] }).queryDrivers(range("out", 3, 0));
  assert.equal(shifted.matches.length, 2);
  assert.deepEqual(shifted.matches.map(match => match.source).sort((a, b) => a.left - b.left), [range("source", 3, 0), range("source", 4, 1)]);
  assert.equal(shifted.segments[0].driverCount, 2);
});

test("adjacent slices coalesce only when they prove the same physical mapping", () => {
  const result = createSignalIntervalIndex({ drivers: [terminal("d", "source", 7, 0)], aliases: [
    alias("hi", range("out", 7, 4), range("source", 7, 4)),
    alias("lo", range("out", 3, 0), range("source", 3, 0))
  ] }).queryDrivers(range("out", 7, 0));
  assert.equal(result.matches.length, 1);
  assert.deepEqual(result.matches[0].requested, { left: 7, right: 0 });
  assert.deepEqual(result.matches[0].source, range("source", 7, 0));
  assert.deepEqual(result.matches[0].aliasIds, ["hi", "lo"]);
  assert.equal(result.segments.length, 1);
});

test("cyclic alias branches are partial while independent proven intervals remain available", () => {
  const result = createSignalIntervalIndex({ drivers: [terminal("valid", "out", 3, 2)], aliases: [
    alias("out-loop", range("out", 1, 0), range("loop", 1, 0)),
    alias("loop-out", range("loop", 1, 0), range("out", 1, 0))
  ] }).queryDrivers(range("out", 3, 0));
  assert.equal(result.partial, true);
  assert.ok(result.diagnostics.some(item => item.code === "interval.alias-cycle"));
  assert.deepEqual(result.matches.map(match => match.requested), [{ left: 3, right: 2 }]);
  assert.deepEqual(segments(result), [
    { left: 3, right: 2, count: 1, recordIds: ["valid"] },
    { left: 1, right: 0, count: 0, recordIds: [] }
  ]);
  const finiteShift = createSignalIntervalIndex({ drivers: [terminal("tail", "n", 2)],
    aliases: [alias("shift", range("n", 1, 0), range("n", 2, 1))] }).queryDrivers(range("n", 0));
  assert.equal(finiteShift.partial, false, "reusing an alias at another position is not a cycle");
  assert.deepEqual(finiteShift.matches[0].source, range("n", 2));
});

test("query, output-membership, proof and input budgets are explicit and preserve bounded results", () => {
  const input = { drivers: [terminal("d", "a", 3, 0)], aliases: [alias("a", range("y", 3, 0), range("a", 3, 0))] };
  const limited = createSignalIntervalIndex(input, { maximumQuerySteps: 1 }).queryDrivers(range("y", 3, 0));
  assert.equal(limited.partial, true);
  assert.ok(limited.diagnostics.some(item => item.code === "interval.query-budget"));
  assert.ok(limited.stats.steps <= 1);
  const records = createSignalIntervalIndex(input, { maximumRecords: 1 });
  assert.equal(records.partial, true);
  assert.equal(records.stats.drivers + records.stats.aliases, 0);
  assert.equal(records.diagnostics[0].code, "interval.record-limit");
  const memberships = createSignalIntervalIndex({ drivers: [terminal("d0", "n", 3, 0), terminal("d1", "n", 3, 0)] },
    { maximumSegmentSources: 1 }).queryDrivers(range("n", 3, 0));
  assert.equal(memberships.partial, true);
  assert.equal(memberships.segments[0].driverCount, 2);
  assert.equal(memberships.segments[0].sourcesTruncated, true);
  const proofs = createSignalIntervalIndex({ ...input, aliases: [...input.aliases,
    alias("b", range("z", 3, 0), range("y", 3, 0))] }, { maximumAliasProofs: 1 }).queryDrivers(range("z", 3, 0));
  assert.equal(proofs.partial, true);
  assert.equal(proofs.matches[0].aliasIds.length, 1);
  assert.ok(proofs.diagnostics.some(item => item.code === "interval.alias-proof-limit"));
});

test("invalid and unsafe widths cannot fabricate aliases or discard unrelated valid drivers", () => {
  const index = createSignalIntervalIndex({ drivers: [terminal("valid", "n", 7, 0), terminal("bad", "x", -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)],
    aliases: [alias("mismatch", range("q", 7, 0), range("n", 3, 0))] });
  assert.equal(index.partial, true);
  assert.deepEqual(index.diagnostics.map(item => item.code).sort(), ["interval.alias-width-mismatch", "interval.record-invalid"]);
  assert.equal(index.queryDrivers(range("n", 7, 0)).matches[0].recordId, "valid");
  assert.deepEqual(index.queryDrivers(range("q", 7, 0)).matches, []);
  const invalidQuery = index.queryDirect(range("n", Number.MAX_SAFE_INTEGER + 1));
  assert.equal(invalidQuery.partial, true);
  assert.ok(invalidQuery.diagnostics.some(item => item.code === "interval.query-invalid"));
  assert.equal(createSignalIntervalIndex(null).diagnostics[0].code, "interval.records-invalid");
  assert.throws(() => normalizeSignalIntervalPolicy({ maximumQuerySteps: "10" }), { code: "INTERVAL_POLICY_INVALID" });
  assert.throws(() => normalizeSignalIntervalPolicy({ maximumQuerySteps: SIGNAL_INTERVAL_POLICY.maximumQuerySteps + 1 }), { code: "INTERVAL_POLICY_INVALID" });
});

test("trillion-bit and safe-integer endpoint ranges remain compact with exact inclusive boundaries", () => {
  const large = 1_000_000_000_000;
  const index = createSignalIntervalIndex({ drivers: [terminal("wide", "bus", large, 0)] });
  const result = index.queryDrivers(range("bus", large - 2, large - 5));
  assert.equal(result.matches.length, 1);
  assert.deepEqual(result.matches[0].source, range("bus", large - 2, large - 5));
  assert.equal(result.stats.materializedBits, 0);
  assert.equal(index.stats.materializedBits, 0);
  assert.ok(result.stats.treeVisits <= 1);
  const edge = Number.MAX_SAFE_INTEGER;
  const end = createSignalIntervalIndex({ drivers: [terminal("end", "limit", edge - 5, edge)] }).queryDrivers(range("limit", edge - 2, edge));
  assert.deepEqual(segments(end), [{ left: edge - 2, right: edge, count: 1, recordIds: ["end"] }]);
});

test("localized lookups visit indexed candidates rather than scanning every record", () => {
  const drivers = Array.from({ length: 4096 }, (_, index) => terminal(`d${index}`, "n", index * 4, index * 4 + 1));
  const result = createSignalIntervalIndex({ drivers }).queryDirect(range("n", 8000, 8001));
  assert.deepEqual(result.matches.map(match => match.recordId), ["d2000"]);
  assert.ok(result.stats.treeVisits < 30, String(result.stats.treeVisits));
  assert.equal(result.partial, false);
});

test("permuting interval records preserves output, proofs and bounded diagnostics", () => {
  const input = { drivers: [terminal("b", "n", 7, 2), terminal("a", "n", 3, 0)],
    aliases: [alias("high", range("out", 7, 4), range("n", 7, 4)), alias("low", range("out", 3, 0), range("n", 3, 0))] };
  const before = structuredClone(input);
  const first = createSignalIntervalIndex(input).queryDrivers(range("out", 7, 0));
  const reversed = createSignalIntervalIndex({ drivers: input.drivers.toReversed(), aliases: input.aliases.toReversed() }).queryDrivers(range("out", 7, 0));
  assert.deepEqual(reversed, first);
  assert.deepEqual(input, before);
});

test("small interval aliases agree with an independent positional bit oracle", () => {
  for (const left of [0, 3]) for (const targetLeft of [5, 8]) {
    const right = left === 0 ? 3 : 0, targetRight = targetLeft === 5 ? 8 : 5;
    const input = { drivers: [terminal("lo", "a", 0, 1), terminal("hi", "a", 2, 3)],
      aliases: [alias("link", range("y", targetLeft, targetRight), range("a", left, right))] };
    const index = createSignalIntervalIndex(input), step = left <= right ? 1 : -1;
    for (let position = 0; position < 4; position++) {
      const target = targetLeft + (targetLeft <= targetRight ? 1 : -1) * position;
      const source = left + step * position;
      const result = index.queryDrivers(range("y", target));
      assert.equal(result.partial, false);
      assert.deepEqual(result.matches.map(match => [match.recordId, match.source.left, match.source.right]), [[source < 2 ? "lo" : "hi", source, source]]);
    }
  }
});
