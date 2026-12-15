import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { ProperIndex, addNodeSlot, addSegmentSlot } from "../../src/layout/anchor_layered/proper_index.js";
import { capacityCheckpoints, capacityFailureCode, fillCapacity, probeCapacity, properKey } from "../../tools/anchor_1m_capacity.mjs";

test("proper capacity checks both sides of page and single-table boundaries, including exact final entries", () => {
  const page = 2 ** 23, limit = 2 ** 24;
  for (const role of ["node", "segment"]) {
    const reference = "proper-" + role, candidate = "paged-" + role;
    for (const count of [page - 1, page, page + 1, limit - 1, limit, limit + 1]) {
      const expected = [page - 1, page, page + 1, limit - 1, limit, limit + 1].filter(n => n <= count);
      for (const kind of [reference, candidate]) {
        assert.deepEqual(capacityCheckpoints(kind, count).filter(n => n >= page - 1), expected);
      }
    }
    for (const kind of [reference, candidate]) {
      const seen = [];
      const result = fillCapacity(kind, 11, count => seen.push(count));
      assert.deepEqual(seen, [1, 2, 4, 8, 11]);
      assert.deepEqual(result, { ok: true, completed: 11, verifiedOrdinals: 11, reusedPrefix: true });
    }
    assert.equal(properKey(reference, 9), properKey(candidate, 9));
    assert.equal(properKey(reference, 9), role === "node" ? 'dummy:["e0000000009",1,"span"]' : 'segment:["e0000000009",0]');
  }
});

test("small node and segment pages preserve colliding long IDs and detach a changed or shortened prefix", () => {
  const suffix = "x".repeat(16384);
  for (const [role, add] of [["node", addNodeSlot], ["segment", addSegmentSlot]]) {
    const kind = "paged-" + role;
    const ids = [properKey(kind, 0), ...["a", "b", "c"].map(tag =>
      properKey(kind, 1).replace("e0000000001", tag + suffix)), properKey(kind, 4)];
    for (const width of [1, 2, 3]) {
      const put = (slots, id, ordinal) => add(slots, id, ordinal, width);
      function submit(names, previous) {
        const index = new ProperIndex(previous, put);
        for (const name of names) {
          assert.equal(index.has(name), false);
          index.append(name);
          assert.equal(index.has(name), true);
        }
        return index.finish();
      }
      const original = submit(ids);
      assert.equal(submit(ids, original), original);
      for (const names of [ids.slice(0, 3), [ids[0], ids[1], ids[3], ids[2], ids[4]], ids.toReversed()]) {
        const edited = submit(names, original);
        assert.deepEqual([...edited], names.map((id, i) => [id, i]));
        assert.deepEqual([...original.keys()], ids);
      }
      const replay = new ProperIndex(original, put);
      for (const name of ids) replay.append(name);
      assert.equal(replay.has(ids[1]), true);
      assert.equal(replay.has("missing" + suffix), false);
      // Simulate an ID accessor changing between duplicate check and append.
      replay.append(ids[1]);
      const updated = replay.finish();
      assert.equal(updated.get(ids[1]), ids.length);
      assert.deepEqual([...updated.keys()], ids);
      assert.equal(original.get(ids[1]), 1);
    }
  }
});

test("the proper probe distinguishes native insert overflow, stale IDs, and a bad lookup at publication", async () => {
  const noop = () => {};
  const limited = () => new ProperIndex(undefined, (slots, id, ordinal) => {
    if (ordinal === 4) throw new RangeError("Map maximum size exceeded");
    return slots.set(id, ordinal);
  });
  const full = fillCapacity("proper-node", 5, noop, limited);
  assert.equal(full.code, "collection-limit");
  assert.equal(full.firstFailed, 5);
  assert.equal(full.completed, 4);
  assert.equal(full.details.kind, "proper-node");
  assert.match(full.details.error.stack, /ProperIndex.append/);
  const ok = fillCapacity("paged-node", 5, noop, () =>
    new ProperIndex(undefined, (slots, id, ordinal) => addNodeSlot(slots, id, ordinal, 2)));
  assert.equal(ok.verifiedOrdinals, 5);
  const duplicate = fillCapacity("proper-segment", 3, noop, () => ({ has: () => true }));
  assert.equal(duplicate.code, "insert-failed");
  assert.equal(duplicate.firstFailed, 1);
  assert.match(duplicate.details.error.message, /duplicate/);
  const corrupt = fillCapacity("paged-segment", 5, noop, () =>
    new ProperIndex(undefined, (slots, id, n) => addSegmentSlot(slots, id, n === 2 ? 99 : n, 2)));
  assert.equal(corrupt.code, "verify-failed");
  assert.equal(corrupt.firstFailed, null);
  assert.match(corrupt.details.error.message, /slot 2/);
  const cancelled = await probeCapacity({ kind: "paged-segment", entries: 5, signal: AbortSignal.abort() });
  assert.equal(cancelled.code, "cancelled");
  assert.equal(cancelled.process.details, null);
  assert.equal(cancelled.firstFailed, null);
});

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
    const paged = await probeCapacity({ ...options, kind: "paged-segment" });
    assert.equal(paged.ok, true);
    assert.equal(paged.verifiedOrdinals, options.entries);
    assert.equal(paged.reusedPrefix, true);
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
