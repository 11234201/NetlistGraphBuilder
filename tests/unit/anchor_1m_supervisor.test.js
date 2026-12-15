import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { summarize, supervise } from "../../tools/anchor_1m_supervisor.mjs";

const start = "send('start', 'alpha');";
const wait = "setInterval(() => {}, 1000);";
const linux = process.platform === "linux";

function run(body, overrides) {
  const setup = "const send = (event, name) => console.log(JSON.stringify({ event, name }));";
  return supervise({ command: process.execPath, args: ["-e", setup + body], timeoutMs: 10000, ...overrides });
}

test("supervisor streams cases, preserves split UTF-8 and bounds the stderr tail", async () => {
  const events = [];
  const result = await run(`
    send("ready");
    const bytes = Buffer.from(JSON.stringify({ event: "start", name: "实例" }) + "\\r\\n");
    const i = bytes.indexOf("实") + 1;
    process.stdout.write(bytes.subarray(0, i));
    setTimeout(() => {
      process.stdout.write(bytes.subarray(i));
      send("phase", "实例"); send("result", "实例");
      send("start", "beta"); send("result", "beta");
      process.stderr.write("x".repeat(9000) + "tail");
      process.stdout.write(JSON.stringify({ event: "done" }));
    }, 140);
  `, { onEvent: event => events.push(event), caseTimeoutMs: 1000 });
  assert.equal(result.failure, null);
  assert.equal(result.code, 0);
  assert.equal(result.signal, null);
  assert.equal(result.activeName, null);
  assert.equal(result.details, null);
  assert.equal(result.stderrTruncated, true);
  assert.ok(result.stderr.endsWith("tail") && result.stderr.length <= 4096);
  assert.deepEqual(events.map(item => item.event), ["ready", "start", "phase", "result", "start", "result", "done"]);
  assert.equal(events[1].name, "实例");
  if (linux) {
    assert.ok(result.peakMaps > 0 && result.peakRssKiB > 0);
    assert.match(result.state, /^[A-Z]$/);
  }
});

test("supervisor enforces separate process, case and Linux memory limits", async () => {
  const timed = await run(wait, { timeoutMs: 75 });
  assert.equal(timed.failure, "timeout");
  const slow = await run(start + wait, { caseTimeoutMs: 50 });
  assert.equal(slow.failure, "case-timeout");
  assert.equal(slow.activeName, "alpha");
  assert.equal(slow.details.caseName, "alpha");
  assert.equal(slow.details.operation, "benchmark.anchor-1m.supervise");
  const between = await run(start + "send('result', 'alpha'); setTimeout(() => send('done'), 130);",
    { caseTimeoutMs: 50 });
  assert.equal(between.failure, null);
  if (linux) {
    const memory = await run(wait, { rssMiB: 1 });
    assert.equal(memory.failure, "rss-limit");
    assert.ok(memory.peakRssKiB > 1024);
  }
  assert.equal((await run(wait, { timeoutMs: 1 })).failure, "timeout");
  assert.equal((await run("send('done');", { timeoutMs: 2 ** 31 - 1 })).failure, null);
  await assert.rejects(run(wait, { timeoutMs: 0 }), RangeError);
  await assert.rejects(run(wait, { timeoutMs: 2 ** 31 }), RangeError);
  await assert.rejects(run(wait, { caseTimeoutMs: NaN }), RangeError);
  await assert.rejects(run(wait, { rssMiB: 0 }), RangeError);
});

test("the parent records one clock for receipt and enforces the earliest deadline including ties", async () => {
  for (const [timeoutMs, received, expected] of [
    [30000, 10999.75, null], [30000, 11000, "case-timeout"], [30000, 11001, "case-timeout"],
    [11000, 11000, "timeout"], [10500, 10999.75, "timeout"]
  ]) {
    let ms = 0;
    const records = [];
    const outcome = await run("send('ready');" + start + "send('result', 'alpha'); send('done');", {
      now: () => 45000 + ms, timeoutMs, caseTimeoutMs: 10000,
      onEvent({ event }, processMs, { pid, caseDeadlineMs }) {
        records.push({ event, processMs, pid, caseDeadlineMs });
        if (event === "ready") ms = 1000;
        if (event === "start") ms = received;
      }
    });
    assert.equal(outcome.failure, expected);
    assert.equal(outcome.deadlineMs, timeoutMs);
    assert.equal(outcome.elapsedMs, received);
    assert.ok(outcome.pid > 0 && records.every(row => row.pid === outcome.pid));
    assert.deepEqual(records.map(row => row.event), expected ? ["ready", "start"] : ["ready", "start", "result", "done"]);
    assert.equal(records[1].processMs, 1000);
    assert.equal(records[1].caseDeadlineMs, 11000);
    if (expected) {
      assert.equal(outcome.details.code, expected);
      assert.equal(outcome.details.jobId, outcome.pid);
      assert.equal(outcome.details.caseDeadlineMs, 11000);
      assert.equal(outcome.details.deadlineMs, timeoutMs);
      assert.equal(outcome.details.caseName, "alpha");
      assert.equal(outcome.details.error.message, expected);
    } else {
      assert.equal(records[2].processMs, received);
      assert.equal(records[2].caseDeadlineMs, 11000);
      assert.equal(records[3].caseDeadlineMs, null);
    }
  }
});

test("the close deadline still applies after done and excludes post-close sink work", async () => {
  for (const ms of [9999.75, 10000, 10001]) {
    let time = 0;
    const outcome = await run(start + "send('result', 'alpha'); send('done');", {
      now: () => time, onEvent(row) { if (row.event === "done") time = ms; }
    });
    assert.equal(outcome.elapsedMs, ms);
    assert.equal(outcome.failure, ms < 10000 ? null : "timeout");
    assert.equal(outcome.activeName, null);
  }
  let time = 0;
  const trailing = await run("process.stdout.write(JSON.stringify({ event: 'done' }));", {
    now: () => time, onEvent() { time = 10001; }
  });
  assert.equal(trailing.failure, null);
  assert.equal(trailing.elapsedMs, 0);
  assert.equal(time, 10001);
});

test("cancellation stops only the active worker and discards buffered events without logging an error", async () => {
  const controller = new AbortController();
  const seen = [];
  const cancelled = await run(start + "send('result', 'alpha'); send('done');" + wait, {
    signal: controller.signal, onEvent(row) {
      seen.push(row.event);
      controller.abort();
    }
  });
  assert.equal(cancelled.failure, "cancelled");
  assert.equal(cancelled.details, null);
  assert.equal(cancelled.activeName, "alpha");
  assert.ok(cancelled.pid > 0);
  assert.deepEqual(seen, ["start"]);
  const skipped = await run(wait, { signal: controller.signal });
  assert.equal(skipped.failure, "cancelled");
  assert.equal(skipped.pid, null);
  assert.equal(skipped.details, null);
  const stale = await run(start + `console.log(JSON.stringify({ event: "result", name: "alpha",
    pid: process.pid + 1 })); send("done");`);
  assert.equal(stale.failure, "invalid-output");
  assert.equal(stale.details.caseName, "alpha");
  assert.equal(stale.details.jobId, stale.pid);
  assert.equal((await run(start + "send('result', 'alpha'); send('done');")).failure, null);
});

test("memory timeline measures child procfs reads without mixing them into the case protocol",
  { skip: !linux }, async () => {
    const readings = [], events = [];
    const outcome = await run("setTimeout(() => { send('ready'); send('done'); }, 120);", {
      onSample: row => readings.push(row), onEvent: row => events.push(row.event)
    });
    assert.equal(outcome.failure, null);
    assert.deepEqual(events, ["ready", "done"]);
    assert.ok(readings.length > 0);
    assert.ok(outcome.procfs.mapsReads >= readings.length);
    assert.ok(outcome.procfs.statusReads >= outcome.procfs.mapsReads);
    assert.ok(outcome.procfs.statusMs >= 0 && outcome.procfs.mapsMs >= 0);
    assert.ok(readings.some(row => row.rssKiB > 0));
    let previous = 0;
    for (const row of readings) {
      assert.equal(row.event, "memory");
      assert.ok(row.pid === readings[0].pid && row.pid > 0 && row.pid !== process.pid);
      assert.ok(row.processMs >= previous && row.processMs + row.readMs <= outcome.elapsedMs);
      assert.ok(row.readMs >= 0 && row.maps > 0 && row.maps <= outcome.peakMaps);
      assert.ok(row.vmSizeKiB >= 0 && row.rssKiB >= 0 && row.hwmKiB <= outcome.peakRssKiB);
      previous = row.processMs;
    }
    const error = Object.assign(new Error("sample write", { cause: new Error("quota") }), { code: "ENOENT" });
    const failed = await run(wait, { onSample() { throw error; } });
    assert.equal(failed.failure, "event-error");
    assert.equal(failed.details.error.stack, error.stack);
    assert.equal(failed.details.error.cause.message, "quota");
  });

test("case timeout preserves the last complete simplex prefix and discards a partial next line", async () => {
  const received = [];
  const sample = { event: "phase", state: "sample", phase: "assignLayers", component: 0,
    progress: { step: "pivot", completed: 128, decisionSha: "a".repeat(64), equivalentScans: 128 * 37 } };
  const result = await run(start + `
    console.log(JSON.stringify(${JSON.stringify(sample)}));
    process.stdout.write('{"event":"phase","progress":{"completed":256');
  ` + wait, { caseTimeoutMs: 200, onEvent: row => received.push(row) });
  assert.equal(result.failure, "case-timeout");
  assert.equal(result.activeName, "alpha");
  assert.deepEqual(received, [{ event: "start", name: "alpha" }, sample]);
});

test("supervisor distinguishes missing protocol records, exit, signal and failed spawn", async () => {
  assert.equal((await run("send('ready')")).failure, "missing-done");
  assert.equal((await run(start + "send('done')")).failure, "missing-result");
  const exit = await run("send('done'); process.exitCode = 7;");
  assert.equal(exit.code, 7);
  assert.equal(exit.failure, "exit");
  if (linux) {
    const killed = await run("process.kill(process.pid, 'SIGKILL')");
    assert.equal(killed.failure, "signal");
    assert.equal(killed.signal, "SIGKILL");
  }
  const missing = await run("", { command: process.execPath + ".missing-executable" });
  assert.equal(missing.failure, "spawn-error");
  assert.equal(missing.details.error.code, "ENOENT");
  assert.match(missing.details.error.stack, /spawn/);
});

test("a delayed timer cannot accept a result behind a blocked event sink", async () => {
  const received = [];
  const result = await run(start + "send('result', 'alpha'); send('done');", {
    caseTimeoutMs: 30,
    onEvent(event) {
      received.push(event.event);
      if (event.event === "start") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
    }
  });
  assert.equal(result.failure, "case-timeout");
  assert.equal(result.activeName, "alpha");
  assert.deepEqual(received, ["start"]);
});

test("a worker high-water sample preserves its phase and enforces the limit between polls",
  { skip: !linux }, async () => {
    const exact = await run(start + `
      console.log(JSON.stringify({ event: "phase", memory: { processPeakRssKiB: 4194304 } }));
      send("result", "alpha"); send("done");
    `, { rssMiB: 4096 });
    assert.equal(exact.peakRssKiB, 4194304);
    assert.equal(exact.failure, null);
    const records = [];
    const result = await run(start + `
      console.log(JSON.stringify({ event: "phase", phase: "orientGraph",
        memory: { processPeakRssKiB: 8388608 } }));
      send("result", "alpha"); send("done");
    `, { rssMiB: 4096, onEvent: event => records.push(event) });
    assert.equal(result.peakRssKiB, 8388608);
    assert.equal(result.failure, "rss-limit");
    assert.equal(result.activeName, "alpha");
    assert.equal(records.at(-1).phase, "orientGraph");
  });

test("supervisor rejects corrupted, overlong and out-of-order records", async () => {
  const malformed = await run("console.log('netlist-secret');" + wait);
  assert.equal(malformed.failure, "invalid-output");
  assert.equal(malformed.details.error.name, "SyntaxError");
  assert.doesNotMatch(JSON.stringify(malformed), /netlist-secret/);
  for (const body of [
    "process.stdout.write(Buffer.from([0xff]))",
    "process.stdout.write(' '.repeat(2 ** 20 + 1));" + wait,
    start + "send('result', 'beta'); send('done');",
    start + "send('start', 'beta');",
    "send('done'); send('done');"
  ]) assert.equal((await run(body)).failure, "invalid-output", body);
});

test("a broken event sink terminates the child and retains sanitized stack and cause", async () => {
  const error = new Error("writing samples", { cause: new Error("disk full") });
  error.diagnostic = { source: "secret", index: 3 };
  const result = await run(start + wait, { onEvent() { throw error; } });
  assert.equal(result.failure, "event-error");
  assert.equal(result.details.code, result.failure);
  assert.equal(result.details.caseName, "alpha");
  assert.equal(result.details.error.stack, error.stack);
  assert.equal(result.details.error.cause.message, "disk full");
  assert.deepEqual(result.details.error.diagnostic, { index: 3 });
});

function record(name, fields) {
  return { name, ok: true, provider: DEFAULT_LAYOUT_PROVIDER_ID, sha: "a".repeat(64),
    ms: 12, prepMs: 3, joinMs: 2, verifyMs: 5, ...fields };
}

test("summary uses the manifest denominator and only counts complete, verified timings", () => {
  const names = ["a", "b", "unseen", "timeout", "wrong", "invalid", "partial", "duration"];
  const rows = [
    record("b", { ms: 28, joinMs: null }), record("a"), { name: "timeout", ok: false, code: "case-timeout" },
    record("wrong", { provider: "elk-layered" }), record("invalid", { sha: "bad" }),
    record("partial", { ok: 1 }), record("duration", { joinMs: 13 })
  ];
  const summary = summarize(names, rows);
  assert.equal(summary.total, 8);
  assert.equal(summary.passed, 2);
  assert.equal(summary.failed, 6);
  assert.deepEqual(summary.missing, ["unseen"]);
  assert.deepEqual(summary.failures, { missing: 1, "case-timeout": 1, "unexpected-provider": 1,
    "invalid-sha": 1, failed: 1, "invalid-duration": 1 });
  assert.deepEqual(summary.ms, { count: 2, sum: 40, median: 20, p95: 28, max: 28 });
  assert.deepEqual(summary.mainMs, { count: 1, sum: 10, median: 10, p95: 10, max: 10 });
  assert.equal(summary.joinMs.sum, 2);
  assert.equal(summary.prepMs.sum, 6);
  assert.equal(summary.verifyMs.sum, 10);
  assert.equal(summarize(["wrong"], [rows[3]], "elk-layered").passed, 1);
});

test("summary rejects ambiguous sets and uses nearest rank without inserting timeouts", () => {
  assert.throws(() => summarize([], []), /Empty/);
  assert.throws(() => summarize(["a", "a"], []), /duplicate/);
  assert.throws(() => summarize(["a"], [record("b")]), /Unexpected/);
  assert.throws(() => summarize(["a"], [record("a"), record("a")]), /Duplicate/);
  const empty = summarize(["a"], []);
  assert.equal(empty.failed, 1);
  assert.deepEqual(empty.ms, { count: 0, sum: 0, median: null, p95: null, max: null });
  const names = Array.from({ length: 483 }, (_, index) => String(index + 1));
  const complete = summarize(names, names.map(name => record(name, { ms: Number(name), joinMs: 0 })));
  assert.equal(complete.passed, 483);
  assert.equal(complete.ms.p95, 459);
  assert.equal(complete.mainMs.median, 242);
});

test("phase distributions exclude missing probes, partial measurements and invalid durations", () => {
  const summary = summarize(["a", "b", "c", "d", "e"], [
    record("a", { stats: { phasesMs: { orientGraph: 0, routeEdges: 4 } } }),
    record("b", { stats: { phasesMs: { orientGraph: 2 } } }),
    record("c", { joinMs: null }),
    record("d", { ok: false, code: "timeout", stats: { phasesMs: { routeEdges: 150000 } } }),
    record("e", { stats: { phasesMs: { routeEdges: null } } })
  ]);
  assert.deepEqual(summary.failures, { timeout: 1, "invalid-duration": 1 });
  assert.equal(summary.passed, 3);
  assert.deepEqual(summary.phasesMs, {
    orientGraph: { count: 2, sum: 2, median: 1, p95: 2, max: 2 },
    routeEdges: { count: 1, sum: 4, median: 4, p95: 4, max: 4 }
  });
});

test("an incomplete or contradictory probe cannot pass as a plain timing", () => {
  const rows = [
    record("a", { stats: {} }), record("b", { stats: { phasesMs: {} } }),
    record("c", { stats: { phasesMs: { orientGraph: 3 } }, joinMs: null }),
    record("d", { stats: { phasesMs: { placeNetlistBusJoins: 7 } } })
  ];
  const summary = summarize(rows.map(row => row.name), rows);
  assert.equal(summary.passed, 0);
  assert.deepEqual(summary.failures, { "invalid-probe": 4 });
});
