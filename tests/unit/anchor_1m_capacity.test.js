import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { capacityFailureCode, fillCapacity, probeCapacity } from "../../tools/anchor_1m_capacity.mjs";

test("capacity probes preserve the requested prefix, final offset and exact first failure", () => {
  for (const kind of ["map", "set", "id-map", "weak-map", "u32"]) {
    const checkpoints = [];
    assert.deepEqual(fillCapacity(kind, 11, count => checkpoints.push(count)), { ok: true, completed: 11 });
    assert.deepEqual(checkpoints, [1, 2, 4, 8, 11]);
  }
  const cause = new Error("storage");
  const error = new RangeError("Map maximum size exceeded", { cause });
  error.diagnostic = { source: "hidden", index: 3 };
  class LimitedMap extends Map {
    set(key, value) {
      if (this.size === 3) throw error;
      return super.set(key, value);
    }
  }
  const checkpoints = [];
  const result = fillCapacity("map", 7, (count, state) => checkpoints.push([count, state]), () => new LimitedMap());
  assert.deepEqual(checkpoints, [[1, "checkpoint"], [2, "checkpoint"], [3, "failed"]]);
  assert.equal(result.ok, false);
  assert.equal(result.code, "collection-limit");
  assert.equal(result.completed, 3);
  assert.equal(result.firstFailed, 4);
  assert.equal(result.details.operation, "benchmark.anchor-1m.capacity");
  assert.equal(result.details.code, result.code);
  assert.equal(result.details.stage, "insert");
  assert.equal(result.details.kind, "map");
  assert.equal(result.details.entries, 7);
  assert.equal(result.details.jobId, process.pid);
  assert.equal(result.details.error.stack, error.stack);
  assert.equal(result.details.error.cause.message, cause.message);
  assert.deepEqual(result.details.error.diagnostic, { index: 3 });
  const lost = fillCapacity("map", 4, (_, state) => {
    if (state === "failed") throw new Error("Broken memory sampler");
  }, () => new LimitedMap());
  assert.equal(lost.details.finalSampleMissing, true);
  assert.equal(lost.details.error.stack, error.stack);
  assert.equal(lost.firstFailed, 4);
  assert.deepEqual(fillCapacity("map", 3, () => {}, () => new LimitedMap()), { ok: true, completed: 3 });
});

test("unrelated exceptions, corrupted tables and bad arguments do not imply a native collection limit", async () => {
  const noop = () => {};
  const fail = () => { throw new RangeError("Map maximum size exceeded"); };
  const allocate = fillCapacity("map", 3, noop, fail);
  assert.equal(allocate.code, "allocate-failed");
  assert.equal(allocate.firstFailed, null);
  const insertion = fillCapacity("set", 3, noop, () => ({ add: fail }));
  assert.equal(insertion.code, "insert-failed");
  assert.equal(insertion.firstFailed, 1);
  let calls = 0;
  assert.equal(fillCapacity("map", 3, () => { calls++; fail(); }).code, "checkpoint-failed");
  assert.equal(calls, 1);
  assert.equal(fillCapacity("map", 1, noop, () => ({ set: noop, size: 1, get: noop })).code, "verify-failed");
  assert.equal(fillCapacity("u32", 1, noop, () => new Uint32Array(1)).code, "verify-failed");
  const offsets = [0, 0, 0, 0, 0];
  // Slot three lies between power-of-two checkpoints.
  Object.defineProperty(offsets, "3", { set() {}, get: () => 0 });
  assert.equal(fillCapacity("u32", 4, noop, () => offsets).code, "verify-failed");
  for (const bad of [{ kind: "array" }, { entries: 0 }, { entries: 2 ** 32 }, { entries: 1.25 },
    { rssMiB: 0 }, { heapMiB: NaN }, { timeoutMs: 2 ** 31 }]) {
    await assert.rejects(probeCapacity({ kind: "map", entries: 3, ...bad }), /--/);
  }
  const run = spawnSync(process.execPath, ["tools/anchor_1m_capacity.mjs", "--kind", "set", "--entries", "3e2"],
    { encoding: "utf8", timeout: 10000 });
  assert.equal(run.status, 1, run.stderr || run.error?.message);
  const details = JSON.parse(run.stderr);
  assert.equal(details.code, "run-failed");
  assert.equal(details.jobId, run.pid);
  assert.equal(details.operation, "benchmark.anchor-1m.capacity");
  assert.match(details.error.stack, /RangeError: Invalid --entries/);
});

test("native allocation evidence never masks a supervisor limit or implies an observed collection cap", () => {
  const stderr = "FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory";
  assert.equal(capacityFailureCode({ failure: "signal", stderr }), "heap-allocation-failed");
  assert.equal(capacityFailureCode({ failure: "exit", stderr: "std::bad_alloc" }), "native-allocation-failed");
  assert.equal(capacityFailureCode({ failure: "signal", stderr: "Map maximum size exceeded" }), "signal");
  assert.equal(capacityFailureCode({ failure: "rss-limit", stderr }), "rss-limit");
  assert.equal(capacityFailureCode({ failure: "timeout", stderr }), "timeout");
});

test("the Linux capacity runner uses a separate worker and keeps timeout and RSS failures distinct",
  { skip: process.platform !== "linux" }, async () => {
    const options = { kind: "id-map", entries: 7, heapMiB: 128, rssMiB: 512, timeoutMs: 10000 };
    const ok = await probeCapacity(options);
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.notEqual(ok.pid, process.pid);
    assert.equal(ok.completed, options.entries);
    assert.equal(ok.process.failure, null);
    assert.equal(ok.process.code, 0);
    assert.ok(ok.process.peakRssKiB > 0);
    assert.deepEqual(ok.samples.map(sample => sample.completed), [1, 2, 4, 7]);
    const sentinel = await probeCapacity({ ...options, kind: "u32", entries: 1 });
    assert.equal(sentinel.ok, true);
    assert.deepEqual(sentinel.samples.map(row => row.completed), [1]);
    for (const sample of ok.samples) {
      assert.ok(sample.elapsedMs >= 0 && sample.processPeakRssKiB > 0);
      assert.ok(sample.heapUsed > 0 && sample.rss > 0);
      assert.equal(sample.state, "checkpoint");
    }
    for (const [override, code] of [[{ timeoutMs: 1 }, "timeout"], [{ rssMiB: 1 }, "rss-limit"]]) {
      const failed = await probeCapacity({ ...options, ...override });
      assert.equal(failed.ok, false);
      assert.equal(failed.code, code);
      assert.equal(failed.firstFailed, null);
      assert.equal(failed.process.details.code, code);
      assert.equal(failed.process.details.operation, "benchmark.anchor-1m.supervise");
      assert.ok(failed.process.details.error.stack);
    }
  });
