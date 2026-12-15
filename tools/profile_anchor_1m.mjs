// Linux CLI. Keep input inventory, large evidence and individual case logs outside git.
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../src/layout/providerDefaults.js";
import { sanitizeLogDetails } from "../src/foundation/log_details.js";
import { supervise, summarize } from "./anchor_1m_supervisor.mjs";

const worker = fileURLToPath(new URL("./anchor_1m_worker.mjs", import.meta.url));

export async function readSpec(manifest, key, signal) {
  signal?.throwIfAborted();
  const spec = JSON.parse(readFileSync(manifest, "utf8")).inputs?.[key];
  if (!["proc", "coarse", "mapped"].includes(spec?.stage) || typeof spec.file !== "string"
      || !["full", "modules"].includes(spec.kind) || !Array.isArray(spec.names)
      || ![spec.heapMiB, spec.rssMiB, spec.timeoutMs, spec.shards].every(x => Number.isSafeInteger(x) && x > 0)
      || spec.shards > spec.names.length || !spec.top || spec.timeoutMs > 0x7fffffff
      || (spec.kind === "modules" && (!Number.isSafeInteger(spec.caseTimeoutMs)
        || spec.caseTimeoutMs <= 0 || spec.caseTimeoutMs > spec.timeoutMs))
      || (spec.kind === "full" && (spec.names.length !== 1 || spec.names[0] !== spec.top))) {
    throw new Error("Invalid input or quota");
  }
  summarize(spec.names, []);
  for (const field of ["file", "library", "liberty"]) {
    if (field !== "file" && !spec[field]) continue;
    const path = resolve(dirname(manifest), spec[field]);
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(path, { signal })) digest.update(chunk);
    if (digest.digest("hex") !== spec[field + "Sha256"]) throw new Error("Hash mismatch for " + field);
    spec[field] = path;
  }
  return spec;
}

async function runShard({ spec, names, providerId, plain, probeArgs, timeline, signal }, append) {
  const rows = [], pending = new Set(names);
  let failedProcesses = 0;
  while (pending.size) {
    // Number worker launches within this shard, even if Linux reuses a PID.
    const attempt = failedProcesses + 1;
    let lastPhase, ready = false, writeFailure;
    const writes = { records: 0, appendMs: 0 };
    function log(event) {
      const before = timeline ? performance.now() : 0;
      try { append({ ...event, attempt }); }
      catch (error) {
        // A persistent I/O failure must not mask the original exception
        // when publishing the process outcome after stopping the worker.
        writeFailure ??= { error };
        throw writeFailure.error;
      }
      if (timeline) {
        writes.records++;
        writes.appendMs += performance.now() - before;
      }
    }
    const job = { spec, names: [...pending], providerId, plain, timeline };
    const outcome = await supervise({
      command: process.execPath, args: ["--max-old-space-size=" + spec.heapMiB, worker, JSON.stringify(job), ...probeArgs],
      timeoutMs: spec.timeoutMs, rssMiB: spec.rssMiB, caseTimeoutMs: spec.caseTimeoutMs, signal,
      onSample: timeline ? sample => {
        // Reference the last event received by the parent. Do not retain
        // another copy of the progress payload or infer current child work.
        const last = lastPhase && { phase: lastPhase.phase, state: lastPhase.state, component: lastPhase.component,
          step: lastPhase.progress?.step, processMs: lastPhase.processMs };
        log({ ...sample, last });
      } : undefined,
      onEvent(event, processMs, { pid, caseDeadlineMs }) {
        // Only the parent knows the shard, attempt and receipt clock.
        if (["shard", "attempt", "processMs", "caseDeadlineMs"].some(key => Object.hasOwn(event, key))) {
          throw new Error("Unexpected worker timing or attempt");
        }
        event = { ...event, pid, processMs };
        if (event.event === "start" || event.event === "result") event.caseDeadlineMs = caseDeadlineMs;
        log(event);
        if (event.event === "ready") {
          if (event.provider !== providerId || event.modules !== spec.names.length) throw new Error("Bad inventory");
          ready = true;
        }
        if (!ready) throw new Error("Missing warmup or inventory");
        if (event.event === "start") {
          if (!pending.has(event.name)) throw new Error("Unexpected or repeated case");
          lastPhase = null;
        }
        if (event.event === "phase") lastPhase = event;
        if (event.event === "result") {
          if (!plain && event.ok && !event.stats) throw new Error("Missing probe data");
          rows.push(event);
          pending.delete(event.name);
          lastPhase = undefined;
        }
      }
    });
    // Excludes this record and the manifest/summary outside the worker.
    log({ event: "process", ...outcome, ...(timeline ? { writes } : {}) });
    if (!outcome.failure) break;
    failedProcesses++;
    if (!pending.delete(outcome.activeName)) break;
    const failure = { name: outcome.activeName, provider: providerId, ok: false, code: outcome.failure, lastPhase };
    log({ event: "interrupted", pid: outcome.pid, ...failure });
    rows.push(failure);
    // Resume only cases that have never started, in a fresh worker.
    if (signal?.aborted || !["case-timeout", "rss-limit", "exit", "signal"].includes(outcome.failure)) break;
  }
  return { rows, failedProcesses };
}

function pivotNumber(name, value, minimum) {
  if (value === undefined) return undefined;
  if ((typeof value !== "string" && typeof value !== "number") || !/^(0|[1-9]\d*)$/.test(value)
      || !Number.isSafeInteger(Number(value)) || Number(value) < minimum) {
    throw new RangeError("Invalid --" + name);
  }
  return Number(value);
}

export async function profile({ manifest, key, output, plain = false, timeline = false, provider = DEFAULT_LAYOUT_PROVIDER_ID,
  only, timeoutMs, pivotAt, stopAfterPivots, signal }) {
  pivotAt = pivotNumber("pivotAt", pivotAt, 0);
  stopAfterPivots = pivotNumber("stopAfterPivots", stopAfterPivots, 1);
  const diagnostics = pivotAt !== undefined || stopAfterPivots !== undefined;
  if (typeof timeline !== "boolean" || (timeline && plain)) throw new Error("Timeline requires a diagnostic run");
  if (diagnostics && plain) throw new Error("Pivot diagnostics cannot use --plain");
  const before = performance.now();
  const spec = await readSpec(manifest, key, signal);
  const preflightMs = performance.now() - before;
  signal?.throwIfAborted();
  if (!plain && provider !== "native-layered") throw new Error("Use --plain for other providers");
  if (stopAfterPivots !== undefined && spec.kind !== "full" && only === undefined) {
    throw new Error("--stopAfterPivots requires a full input or --only");
  }
  if (only !== undefined) {
    if (!spec.names.includes(only)) throw new Error("Unknown case");
    spec.shards = 1;
    if (timeoutMs !== undefined) {
      if (!/^[1-9]\d*$/.test(timeoutMs) || Number(timeoutMs) > 0x7fffffff) throw new Error("Invalid retry limit");
      spec.timeoutMs = Number(timeoutMs);
      delete spec.caseTimeoutMs;
    }
  } else if (timeoutMs !== undefined) throw new Error("Extended retries require --only");
  const names = only === undefined ? spec.names : [only];
  const probeArgs = diagnostics ? ["--anchor-1m-pivots", JSON.stringify({ pivotAt, stopAfterPivots })] : [];
  writeFileSync(output, JSON.stringify({ event: "config", key, spec, provider, plain, timeline, only, pivotAt, stopAfterPivots,
    node: process.version, v8: process.versions.v8, preflightMs,
    mapLimit: Number(readFileSync("/proc/sys/vm/max_map_count", "utf8")) }) + "\n", { flag: "wx" });
  const shards = Array.from({ length: spec.shards }, () => []);
  names.forEach((name, i) => shards[i % shards.length].push(name));
  const stop = new AbortController();
  const workerSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  const jobs = shards.map((subset, shard) => runShard({
    spec, names: subset, providerId: provider, plain, probeArgs, timeline, signal: workerSignal
  }, event => appendFileSync(output, JSON.stringify({ ...event, shard }) + "\n")));
  let results;
  try { results = await Promise.all(jobs); }
  catch (error) {
    // A fatal append failure makes the whole shared evidence file unusable.
    // Drain every sibling before the caller can start a replacement run.
    stop.abort();
    await Promise.allSettled(jobs);
    throw error;
  }
  const summary = summarize(names, results.flatMap(result => result.rows), provider);
  summary.failedProcesses = results.reduce((sum, item) => sum + item.failedProcesses, 0);
  appendFileSync(output, JSON.stringify({ event: "summary", ...summary }) + "\n");
  return summary;
}

async function main() {
  const { values } = parseArgs({ options: {
    manifest: { type: "string" }, key: { type: "string" }, output: { type: "string" },
    only: { type: "string" }, timeoutMs: { type: "string" }, plain: { type: "boolean" },
    timeline: { type: "boolean" },
    pivotAt: { type: "string" }, stopAfterPivots: { type: "string" },
    provider: { type: "string", default: process.env.BENCHMARK_PROVIDER || DEFAULT_LAYOUT_PROVIDER_ID }
  } });
  const controller = new AbortController();
  const interrupt = () => { process.exitCode = 130; controller.abort(); };
  const terminate = () => { process.exitCode = 143; controller.abort(); };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    const summary = await profile({ ...values, signal: controller.signal });
    console.log(JSON.stringify({ key: values.key, provider: values.provider, ...summary }));
    if (summary.failed || summary.failedProcesses) process.exitCode ??= 1;
  } catch (error) {
    if (!controller.signal.aborted || (error !== controller.signal.reason && error?.code !== "ABORT_ERR")) throw error;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.exitCode = 1;
    console.error(JSON.stringify(sanitizeLogDetails({ operation: "benchmark.anchor-1m",
      code: "run-failed", error })));
  });
}
