// Run the ordinary Linux profiler with a frozen plan. Replay its append-only
// records independently of the CLI summary before awarding any coverage.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { sanitizeLogDetails } from "../src/foundation/log_details.js";
import { frozenRun } from "./anchor_1m_limits.mjs";
import { summarize } from "./anchor_1m_supervisor.mjs";

function requireEvidence(ok, reason) {
  if (!ok) throw new Error("Invalid 1M evidence: " + reason);
}
const time = value => Number.isFinite(value) && value >= 0;
const positive = value => Number.isSafeInteger(value) && value > 0;
const resumable = new Set(["case-timeout", "signal", "rss-limit", "exit"]);
const successfulFields = new Set(["event", "pid", "shard", "attempt", "processMs", "caseDeadlineMs",
  "name", "provider", "ok", "rawNodes", "rawEdges", "nodes", "edges", "prepMs", "ms", "verifyMs", "sha"]);

function checkShard(events, expected, { spec, provider }) {
  const rows = [], processes = [];
  let i = 0, attempt = 0;
  while (i < events.length) {
    const pid = events[i].pid;
    let last = 0;
    attempt++;
    function take(kind) {
      const row = events[i++];
      requireEvidence(row?.event === kind && row.pid === pid && row.attempt === attempt && positive(pid), kind);
      if (kind !== "process" && kind !== "interrupted") {
        requireEvidence(time(row.processMs) && row.processMs >= last && row.processMs < spec.timeoutMs, "receipt time");
        last = row.processMs;
      }
      return row;
    }
    let active = null, done = false, caseDeadline = null;
    if (events[i].event !== "process") {
      const ready = take("ready");
      requireEvidence(ready.modules === spec.names.length && ready.provider === provider, "inventory");
      while (events[i]?.event === "start") {
        const start = take("start");
        const deadline = spec.caseTimeoutMs == null ? null : start.processMs + spec.caseTimeoutMs;
        requireEvidence(rows.length < expected.length && start.name === expected[rows.length]
          && start.caseDeadlineMs === deadline, "start");
        active = start.name;
        caseDeadline = deadline;
        if (events[i]?.event === "process") break;
        const row = take("result");
        requireEvidence(row.name === active && row.provider === provider && row.caseDeadlineMs === deadline
          && (deadline === null || row.processMs < deadline) && typeof row.ok === "boolean"
          && row.stats === undefined && row.joinMs === undefined && row.sampling === undefined, "result");
        if (row.ok) requireEvidence(summarize([active], [row], provider).passed === 1
          && Object.keys(row).every(key => successfulFields.has(key))
          && [row.rawNodes, row.rawEdges, row.nodes, row.edges].every(n => Number.isSafeInteger(n) && n >= 0)
          && row.prepMs + row.ms + row.verifyMs <= row.processMs, "verification");
        rows.push(row);
        active = null;
        caseDeadline = null;
      }
      if (events[i]?.event === "done") {
        take("done");
        requireEvidence(!active && rows.length === expected.length, "premature done");
        done = true;
      }
    }
    const p = take("process");
    requireEvidence(p.activeName === active && p.deadlineMs === spec.timeoutMs
      && time(p.elapsedMs) && p.elapsedMs >= last, "close time");
    processes.push(p);
    if (p.failure === null) {
      requireEvidence(done && p.code === 0 && p.signal === null && p.details === null && p.elapsedMs < p.deadlineMs
        && positive(p.peakRssKiB) && p.peakRssKiB <= spec.rssMiB * 1024, "clean close");
    } else {
      requireEvidence(typeof p.failure === "string" && p.failure.length, "process failure");
      if (p.failure === "case-timeout") requireEvidence(active && caseDeadline !== null
        && caseDeadline < spec.timeoutMs && p.elapsedMs >= caseDeadline, "case timeout");
      if (p.failure === "timeout") requireEvidence(p.elapsedMs >= spec.timeoutMs
        && (caseDeadline === null || caseDeadline >= spec.timeoutMs), "process timeout");
      if (p.failure === "rss-limit") requireEvidence(positive(p.peakRssKiB) && p.peakRssKiB > spec.rssMiB * 1024, "RSS limit");
      if (p.failure === "signal") requireEvidence(p.code === null && typeof p.signal === "string" && p.signal, "signal");
      if (p.failure === "exit") requireEvidence(positive(p.code) && p.signal === null, "exit code");
      if (active) {
        const row = take("interrupted");
        requireEvidence(row.name === active && row.provider === provider && row.ok === false
          && row.code === p.failure, "interrupted case");
        rows.push(row);
      }
    }
    if (i < events.length) requireEvidence(active && resumable.has(p.failure) && rows.length < expected.length, "restart");
  }
  requireEvidence(processes.length > 0, "missing process");
  return { rows, processes };
}

export function checkRun(plan, events, exit) {
  const { spec, provider, key, only } = plan;
  const config = events[0];
  requireEvidence(config?.event === "config" && config.key === key && config.provider === provider
    && config.node === plan.environment.node && config.v8 === plan.environment.v8 && config.mapLimit === plan.environment.mapLimit
    && config.plain === true && config.timeline === false && config.only === only
    && config.pivotAt === undefined && config.stopAfterPivots === undefined
    && time(config.preflightMs) && isDeepStrictEqual(config.spec, spec), "configuration");
  const names = only ? [only] : spec.names;
  const shards = Array.from({ length: spec.shards }, () => ({ events: [], expected: [] }));
  names.forEach((name, i) => shards[i % shards.length].expected.push(name));
  for (const row of events.slice(1, -1)) {
    requireEvidence(Number.isInteger(row.shard) && shards[row.shard], "shard");
    shards[row.shard].events.push(row);
  }
  const parts = shards.map(part => checkShard(part.events, part.expected, plan));
  const rows = parts.flatMap(part => part.rows);
  const processes = parts.flatMap(part => part.processes);
  const summary = summarize(names, rows, provider);
  const failedProcesses = processes.filter(p => p.failure).length;
  requireEvidence(isDeepStrictEqual(events.at(-1), { event: "summary", ...summary, failedProcesses }), "summary");
  const passed = !failedProcesses && !summary.failed && exit.code === 0 && exit.signal === null;
  return { version: plan.version, group: plan.group, key, provider, only, manifestSha256: plan.manifestSha256,
    passed, exit, summary, failedProcesses, processes: processes.map(p => ({
      shard: p.shard, attempt: p.attempt, pid: p.pid, code: p.code, signal: p.signal, failure: p.failure,
      elapsedMs: p.elapsedMs, peakRssKiB: p.peakRssKiB, peakMaps: p.peakMaps,
      exceededHistorical: plan.historicalMs ? p.elapsedMs >= plan.historicalMs : undefined
    })) };
}

export async function runCli(args, signals = process, launch = spawn) {
  const child = launch(process.execPath, [fileURLToPath(new URL("./profile_anchor_1m.mjs", import.meta.url)), ...args],
    { stdio: "inherit", windowsHide: true });
  let cancelled;
  function stop(signal) {
    if (cancelled) return;
    cancelled = { code: signal === "SIGINT" ? 130 : 143, signal };
    child.kill(signal);
  }
  const interrupt = () => stop("SIGINT"), terminate = () => stop("SIGTERM");
  signals.on("SIGINT", interrupt);
  signals.on("SIGTERM", terminate);
  try {
    return await new Promise((resolveExit, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolveExit(cancelled ?? { code, signal }));
    });
  } finally {
    signals.off("SIGINT", interrupt);
    signals.off("SIGTERM", terminate);
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    manifest: { type: "string" }, key: { type: "string" }, output: { type: "string" },
    retry: { type: "string" }, diagnostic: { type: "boolean" }
  } });
  const plan = frozenRun(values);
  requireEvidence(!existsSync(values.output) && !existsSync(values.output + ".check.json"), "output already exists");
  requireEvidence(process.version === plan.environment.node && process.versions.v8 === plan.environment.v8
    && Number(readFileSync("/proc/sys/vm/max_map_count", "utf8")) === plan.environment.mapLimit, "host configuration");
  requireEvidence(values.output && !process.env.NODE_OPTIONS && !process.env.LD_PRELOAD
    && !process.env.BENCHMARK_PROVIDER, "output or environment");
  const args = ["--manifest", values.manifest, "--key", values.key, "--output", values.output, "--plain"];
  if (plan.only) args.push("--only", plan.only, "--timeoutMs", String(plan.spec.timeoutMs));
  const exit = await runCli(args);
  if ([130, 143].includes(exit.code) || ["SIGINT", "SIGTERM"].includes(exit.signal)) {
    process.exitCode = exit.code ?? (exit.signal === "SIGINT" ? 130 : 143);
    return;
  }
  const records = readFileSync(values.output, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  const report = checkRun(plan, records, exit);
  writeFileSync(values.output + ".check.json", JSON.stringify(report) + "\n", { flag: "wx" });
  if (!report.passed) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.exitCode = 2;
    console.error(JSON.stringify(sanitizeLogDetails({ operation: "benchmark.anchor-1m.acceptance",
      code: "invalid-evidence", jobId: process.pid, error })));
  });
}
