import assert from "node:assert/strict";

export function verifyConcurrency(workers) {
  assert.equal(workers.length, 50);
  const totals = { requests: 0, graph: 0, trace: 0, successes: 0, graphDuringPublish: 0, traceDuringPublish: 0, busy: 0, http503: 0 };
  for (const worker of workers) {
    for (const key of Object.keys(totals)) {
      assert.ok(Number.isSafeInteger(worker[key]) && worker[key] >= 0, key);
      totals[key] += worker[key];
    }
    assert.ok(worker.requests > 0);
    assert.equal(worker.requests, worker.graph + worker.trace);
    assert.equal(worker.requests, worker.successes + worker.busy + worker.http503, "Unaccounted transport failure");
    assert.ok(worker.graphDuringPublish <= worker.graph && worker.traceDuringPublish <= worker.trace);
    assert.ok(worker.graphDuringPublish + worker.traceDuringPublish <= worker.successes);
  }
  assert.ok(totals.graphDuringPublish > 0 && totals.traceDuringPublish > 0, "Both query types must succeed during publication");
  return totals;
}
