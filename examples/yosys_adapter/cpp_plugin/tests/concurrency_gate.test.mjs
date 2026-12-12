import assert from "node:assert/strict";
import test from "node:test";
import { verifyConcurrency } from "./concurrency_gate.mjs";

const workers = overrides => Array.from({ length: 50 }, () => ({
  requests: 4, graph: 2, trace: 2, successes: 2, graphDuringPublish: 1, traceDuringPublish: 1, busy: 1, http503: 1, ...overrides
}));

test("50 workers complete graph and trace during concurrent publication", () => {
  assert.equal(verifyConcurrency(workers()).successes, 100);
});
test("rejection-only, one-sided and late results fail the publication gate", () => {
  for (const overrides of [{ graphDuringPublish: 0 }, { traceDuringPublish: 0 },
    { successes: 0, graphDuringPublish: 0, traceDuringPublish: 0, busy: 4, http503: 0 },
    { successes: 0, graphDuringPublish: 0, traceDuringPublish: 0, busy: 0, http503: 4 }])
    assert.throws(() => verifyConcurrency(workers(overrides)), /Both query types/);
});
test("a connection failure cannot count as a bounded HTTP rejection", () => {
  assert.throws(() => verifyConcurrency(workers({ http503: 0, boundedSocketRejection: 1 })), /Unaccounted/);
});
