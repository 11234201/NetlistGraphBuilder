import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { EventEmitter } from "node:events";
import { checkRun, runCli } from "../../tools/anchor_1m_acceptance.mjs";
import { completedRows, mergeRows, pairedRows } from "../../tools/anchor_1m_comparison.mjs";
import { frozenRun, sha256 } from "../../tools/anchor_1m_limits.mjs";
import { summarize } from "../../tools/anchor_1m_supervisor.mjs";
import { profile, readSpec } from "../../tools/profile_anchor_1m.mjs";
import { createBufferChain } from "../../tools/buffer_chain.mjs";

const provider = DEFAULT_LAYOUT_PROVIDER_ID;
const exit = { code: 0, signal: null };
const environment = { node: process.version, v8: process.versions.v8, mapLimit: 65530 };
function sample() {
  const name = "small";
  const spec = { names: [name], kind: "full", timeoutMs: 200, shards: 1, rssMiB: 10, heapMiB: 8 };
  const plan = { provider, spec, key: name, environment };
  const rec = { shard: 0, attempt: 1, pid: 123 };
  const result = { ...rec, provider, event: "result", name, ok: true, processMs: 100, caseDeadlineMs: null,
    ms: 40, prepMs: 5, verifyMs: 4, rawNodes: 1, rawEdges: 0, nodes: 1, edges: 0, sha: "1".repeat(64) };
  const events = [
    { ...environment, event: "config", provider, spec: { ...spec }, plain: true, timeline: false, key: name, preflightMs: 10 },
    { ...rec, event: "ready", processMs: 10, provider, modules: 1 },
    { ...rec, event: "start", processMs: 20, name, caseDeadlineMs: null },
    result,
    { ...rec, event: "done", processMs: 110 },
    { ...rec, event: "process", code: 0, signal: null, failure: null, activeName: null, details: null,
      elapsedMs: 199.999, deadlineMs: 200, peakRssKiB: 10240 },
    { event: "summary", ...summarize([name], [result]), failedProcesses: 0 }
  ];
  return { plan, events };
}

test("plain gate rejects drift, incomplete records, deadline equality, post-result failure and stale attempts", () => {
  const { plan, events } = sample();
  assert.equal(checkRun(plan, events, exit).passed, true);
  assert.equal(checkRun(plan, events, { code: 1, signal: null }).passed, false);
  for (const change of [
    e => e[0].spec.caseTimeoutMs = 150,
    e => e[0].spec.heapMiB++,
    e => e[0].mapLimit++,
    e => e[0].provider = "elk-layered",
    e => e[0].pivotAt = 0,
    e => e[0].plain = false,
    e => e.splice(4, 1),
    e => e.splice(3, 0, e[3]),
    e => e[3].processMs = 19,
    e => e[3].attempt++,
    e => e[3].pid++,
    e => e[3].sha = "",
    e => e[3].stats = {},
    e => e[3].layoutStatus = "unroutable",
    e => e[5].elapsedMs = 200,
    e => e[5].elapsedMs = 200.01,
    e => e[5].peakRssKiB++,
    e => e[5].signal = "SIGABRT",
    e => e[5].code = 1,
    e => e[6].failedProcesses++,
    e => e.pop()
  ]) {
    const copy = structuredClone(events);
    change(copy);
    assert.throws(() => checkRun(plan, copy, exit), /Invalid 1M evidence/, String(change));
  }
  Object.assign(events[5], { signal: "SIGABRT", code: null, failure: "signal" });
  events[6].failedProcesses++;
  assert.equal(checkRun(plan, events, exit).passed, false);
});

test("gate resumes only the next unstarted name and retains failed cases separately", () => {
  const { plan, events } = sample();
  Object.assign(plan.spec, { kind: "modules", names: ["slow", "small"], caseTimeoutMs: 100 });
  events[0].spec = { ...plan.spec };
  events[1].modules = 2;
  for (const row of events.slice(1, 6)) row.attempt = 2;
  events[2].caseDeadlineMs = events[3].caseDeadlineMs = 120;
  const rec = { shard: 0, attempt: 1, pid: 123 };
  const interrupted = { ...rec, event: "interrupted", provider, name: "slow", ok: false, code: "case-timeout" };
  events[6] = { event: "summary", ...summarize(plan.spec.names, [interrupted, events[3]]), failedProcesses: 1 };
  events.splice(1, 0, { ...events[1], ...rec }, { ...events[2], ...rec, name: "slow" },
    { ...events[5], ...rec, failure: "case-timeout", activeName: "slow", code: null, signal: "SIGKILL" }, interrupted);
  const report = checkRun(plan, events, { code: 1, signal: null });
  assert.equal(report.passed, false);
  assert.equal(report.summary.passed, 1);
  assert.equal(report.summary.failures["case-timeout"], 1);
  const early = structuredClone(events);
  early[3].elapsedMs = 119.999;
  assert.throws(() => checkRun(plan, early, exit), /case timeout/);
  early[3].elapsedMs = 120;
  assert.equal(checkRun(plan, early, exit).summary.passed, 1);
  for (const [failure, reason] of [["rss-limit", /RSS limit/], ["exit", /exit code/],
    ["timeout", /process timeout/], ["signal", /signal/]]) {
    const invalid = structuredClone(events);
    Object.assign(invalid[3], { failure, signal: null });
    assert.throws(() => checkRun(plan, invalid, exit), reason);
  }
  events[6].name = "slow";
  assert.throws(() => checkRun(plan, events, exit), /start/);
});

test("comparison replays checks, rejects bad exits and never pairs a missing or changed result", () => {
  const { plan, events } = sample();
  const stored = JSON.parse(JSON.stringify(checkRun(plan, events, exit)));
  const rows = completedRows(plan, events, stored, 0);
  assert.equal(rows.length, 1);
  assert.throws(() => completedRows(plan, events, stored, 1), /Unexpected exit/);
  assert.throws(() => completedRows(plan, events, { ...stored, passed: false }, 0), /Inconsistent/);
  const a = new Map(), b = new Map();
  for (const stage of ["proc", "coarse", "mapped"]) mergeRows(a, stage, rows);
  for (const stage of ["proc", "coarse"]) mergeRows(b, stage, [{ ...rows[0], ms: 20 }]);
  const missing = pairedRows(["small"], a, b);
  assert.equal(missing.delta, null);
  assert.deepEqual(missing.missing, ["mapped/small"]);
  mergeRows(b, "mapped", [{ ...rows[0], ms: 20 }]);
  mergeRows(b, "mapped", rows);
  assert.equal(pairedRows(["small"], a, b).delta, -0.5);
  const changed = { ...rows[0], sha: "2".repeat(64) };
  assert.throws(() => mergeRows(b, "proc", [changed]), /Inconsistent duplicate/);
  b.set("proc/small", changed);
  const result = pairedRows(["small"], a, b);
  assert.equal(result.delta, null);
  assert.deepEqual(result.mismatches, ["proc/small"]);
});

test("the first requested signal wins even if a successful child close was already queued", async () => {
  for (const [first, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
    const signals = new EventEmitter(), child = new EventEmitter(), requested = [];
    child.kill = signal => requested.push(signal);
    const run = runCli([], signals, () => child);
    signals.emit(first);
    signals.emit(first === "SIGINT" ? "SIGTERM" : "SIGINT");
    child.emit("close", 0, null);
    assert.deepEqual(await run, { code, signal: first });
    assert.deepEqual(requested, [first]);
    assert.deepEqual(signals.eventNames(), []);
  }
});

test("self-consistent arbitrary manifests cannot replace frozen plans", () => {
  const manifest = "package.json";
  assert.throws(() => frozenRun({ manifest, key: "netcard", retry: "15" }), /Invalid standalone/);
  assert.throws(() => frozenRun({ manifest, key: "netcard", diagnostic: true }), /require a standalone/);
  assert.throws(() => frozenRun({ manifest, key: "proc" }), /Unapproved/);
  const run = spawnSync(process.execPath, ["tools/anchor_1m_acceptance.mjs", "--manifest", manifest, "--key", "flat_proc"],
    { encoding: "utf8" });
  assert.equal(run.status, 2);
  const log = JSON.parse(run.stderr);
  assert.equal(log.operation, "benchmark.anchor-1m.acceptance");
  assert.equal(log.code, "invalid-evidence");
  assert.match(log.error.stack, /frozenRun/);
});

test("real worker verification yields repeatable routed evidence", { skip: process.platform !== "linux" }, async t => {
  const root = mkdtempSync(join(tmpdir(), "limits-worker-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "sample.v"), manifest = join(root, "inputs.json");
  const source = createBufferChain(8), top = source.match(/module\s+(\w+)/)[1];
  writeFileSync(file, source);
  writeFileSync(manifest, JSON.stringify({ inputs: { small: { file, fileSha256: sha256(source),
    names: [top], top, kind: "full", stage: "mapped", shards: 1, heapMiB: 384, rssMiB: 512, timeoutMs: 20000 } } }));
  const plan = { key: "small", spec: await readSpec(manifest, "small"), provider,
    environment: { ...environment, mapLimit: Number(readFileSync("/proc/sys/vm/max_map_count", "utf8")) } };
  const hashes = [];
  for (const tag of ["first", "repeat"]) {
    const output = join(root, tag);
    await profile({ manifest, output, key: plan.key, plain: true });
    const data = readFileSync(output, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(checkRun(plan, data, exit).passed, true);
    hashes.push(data.find(row => row.event === "result").sha);
  }
  assert.equal(hashes[0], hashes[1]);
});
