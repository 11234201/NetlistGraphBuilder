import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { registerDiagnosticErrorSnapshot, sanitizeLogDetails } from "../src/foundation/log_details.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../src/layout/providerDefaults.js";

const maxLine = 1024 * 1024;
const stderrLimit = 4096;
const sampleMs = 100;
const mapsIntervalMs = 1000;

// A large V8 process can be close to the host's 65k mapping limit. Count
// newlines without allocating a multi-megabyte string on each sample.
function countMaps(path, buffer) {
  const fd = openSync(path, "r");
  let count = 0;
  try {
    for (;;) {
      const length = readSync(fd, buffer, 0, buffer.length, null);
      if (!length) return count;
      const part = buffer.subarray(0, length);
      for (let i = part.indexOf(10); i !== -1; i = part.indexOf(10, i + 1)) count++;
    }
  } finally { closeSync(fd); }
}

function validName(name) {
  return typeof name === "string" && name.length > 0;
}

function checkTimeout(value) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 0x7fffffff) {
    throw new RangeError("Invalid process or case timeout in ms");
  }
}

// One worker, no shell or process tree. The caller owns persistence via a
// synchronous onEvent and checks the manifest. A clean exit can include
// individual failed cases. RSS/maps are samples, not allocation hard limits.
export async function supervise({ command, args, timeoutMs, rssMiB, onEvent, onSample, caseTimeoutMs,
  signal, now = () => performance.now() }) {
  checkTimeout(timeoutMs);
  if (caseTimeoutMs != null) checkTimeout(caseTimeoutMs);
  if (rssMiB != null && (!Number.isFinite(rssMiB) || rssMiB <= 0)) throw new RangeError("Invalid RSS limit");
  if (signal != null && !(signal instanceof AbortSignal)) throw new TypeError("Invalid cancellation signal");
  const started = now();
  const elapsed = () => now() - started;
  const result = { pid: null, deadlineMs: timeoutMs, code: null, signal: null,
    failure: null, details: null, stderr: "", stderrTruncated: false,
    peakRssKiB: null, peakMaps: null, state: null, activeName: null };
  let child, caseDeadline = Infinity;
  function fail(code, error) {
    if (result.failure) return;
    result.failure = code;
    if (code !== "cancelled") {
      result.details = sanitizeLogDetails({ operation: "benchmark.anchor-1m.supervise", code,
        jobId: result.pid, caseName: result.activeName, deadlineMs: timeoutMs,
        caseDeadlineMs: Number.isFinite(caseDeadline) ? caseDeadline : null, error: error ?? new Error(code) });
    }
    if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  if (signal?.aborted) return { ...result, failure: "cancelled", elapsedMs: 0 };
  try {
    child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    result.pid = child.pid ?? null;
  } catch (error) {
    fail("spawn-error", error);
    return { ...result, elapsedMs: elapsed() };
  }
  // Capture close itself. Parsing a trailing record and flushing the parent
  // log must not extend an already closed worker's measured lifetime.
  const closed = new Promise(resolve => child.once("close", (code, signal) =>
    resolve({ code, signal, elapsedMs: elapsed() })));
  const cancel = () => fail("cancelled");
  signal?.addEventListener("abort", cancel, { once: true });
  child.once("error", error => fail("spawn-error", error));
  child.stdout.on("error", error => fail("invalid-output", error));
  child.stderr.on("error", error => fail("monitor-error", error));
  child.stderr.setEncoding("utf8").on("data", chunk => {
    result.stderr += chunk;
    if (result.stderr.length > stderrLimit) {
      result.stderrTruncated = true;
      result.stderr = result.stderr.slice(-stderrLimit);
    }
  });

  const buffer = Buffer.allocUnsafe(64 * 1024);
  const reads = onSample && (result.procfs = { statusReads: 0, statusMs: 0, mapsReads: 0, mapsMs: 0 });
  let nextMaps = 0;
  function observePeak(kib) {
    result.peakRssKiB = Math.max(result.peakRssKiB ?? 0, kib);
    if (rssMiB != null && result.peakRssKiB > rssMiB * 1024) fail("rss-limit");
  }
  function sample(forceMaps = false) {
    if (result.failure || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform !== "linux") {
      if (rssMiB != null) fail("monitor-error", new Error("RSS enforcement requires Linux procfs"));
      return;
    }
    const root = "/proc/" + child.pid;
    try {
      const observed = now();
      const status = readFileSync(root + "/status", "utf8");
      if (reads) {
        reads.statusReads++;
        reads.statusMs += now() - observed;
      }
      const state = /^State:\s+(\S)/m.exec(status)?.[1];
      if (state) result.state = state;
      const peak = /^VmHWM:\s+(\d+)/m.exec(status);
      const rss = /^VmRSS:\s+(\d+)/m.exec(status);
      if (peak || rss) {
        observePeak(Math.max(Number(peak?.[1] ?? 0), Number(rss?.[1] ?? 0)));
        if (result.failure) return;
      }
      if (forceMaps || now() >= nextMaps) {
        const beforeMaps = now();
        const maps = countMaps(root + "/maps", buffer);
        if (reads) {
          reads.mapsReads++;
          reads.mapsMs += now() - beforeMaps;
        }
        result.peakMaps = Math.max(result.peakMaps ?? 0, maps);
        nextMaps = now() + mapsIntervalMs;
        // The two procfs reads span an interval, not an atomic snapshot. A
        // zombie can have no maps or Vm fields during the final poll.
        if (onSample && maps && rss && peak) {
          const size = /^VmSize:\s+(\d+)/m.exec(status);
          const sample = { event: "memory", pid: child.pid, processMs: observed - started,
            readMs: now() - observed, maps, rssKiB: Number(rss[1]), hwmKiB: Number(peak[1]),
            vmSizeKiB: size ? Number(size[1]) : null };
          try { onSample(sample); }
          catch (error) { fail("event-error", error); }
        }
      }
    } catch (error) {
      // The process may exit between the status and maps reads.
      if (!["ENOENT", "ESRCH"].includes(error.code)) fail("monitor-error", error);
    }
  }
  child.once("spawn", sample);
  const sampler = setInterval(sample, sampleMs);
  let timer, done = false, ready = false;
  // All deadlines and event times share the same parent-relative clock.
  // Timers can wake early or be delayed by a busy pipe or synchronous sink.
  function checkDeadline(processMs) {
    if (processMs >= Math.min(timeoutMs, caseDeadline)) {
      fail(caseDeadline < timeoutMs ? "case-timeout" : "timeout");
    }
  }
  function scheduleDeadline() {
    clearTimeout(timer);
    if (result.elapsedMs !== undefined) return;
    const remaining = Math.min(timeoutMs, caseDeadline) - elapsed();
    timer = setTimeout(() => {
      checkDeadline(elapsed());
      if (!result.failure) scheduleDeadline();
    }, Math.max(1, Math.ceil(remaining)));
  }
  scheduleDeadline();
  function receive(line, processMs = elapsed()) {
    checkDeadline(processMs);
    if (result.failure) return;
    let event;
    try { event = JSON.parse(line); }
    catch (error) {
      // V8's parser quotes arbitrary input in SyntaxError.message.
      registerDiagnosticErrorSnapshot(error, { name: error.name, message: "Invalid worker JSON",
        stack: error.stack?.match(/\n    at [\s\S]*/)?.[0] });
      return fail("invalid-output", error);
    }
    if (done || (event?.pid !== undefined && event.pid !== result.pid)) return fail("invalid-output");
    const kind = event?.event;
    switch (kind) {
      case "ready":
        if (ready || result.activeName !== null) return fail("invalid-output");
        ready = true;
        break;
      case "start":
        if (!validName(event.name) || result.activeName !== null) return fail("invalid-output");
        result.activeName = event.name;
        if (caseTimeoutMs != null) {
          caseDeadline = processMs + caseTimeoutMs;
          scheduleDeadline();
        }
        break;
      case "phase":
        if (result.activeName === null || (event.name != null && event.name !== result.activeName)) {
          return fail("invalid-output");
        }
        break;
      case "result":
        if (result.activeName === null || event.name !== result.activeName) return fail("invalid-output");
        break;
      case "done":
        if (result.activeName !== null) return fail("missing-result");
        done = true;
        break;
      default: return fail("invalid-output");
    }
    if ((kind === "ready" || kind === "done") && result.elapsedMs === undefined) {
      sample(true);
      processMs = elapsed();
      checkDeadline(processMs);
    }
    if (result.failure) return;
    // The last reported worker high-water mark can fall between polls.
    // Preserve the phase record even if it is what trips the RSS limit.
    const peak = kind === "phase" ? event.memory?.processPeakRssKiB : null;
    const caseDeadlineMs = Number.isFinite(caseDeadline) ? caseDeadline : null;
    try { onEvent?.(event, processMs, { pid: result.pid, caseDeadlineMs }); }
    catch (error) { return fail("event-error", error); }
    if (Number.isSafeInteger(peak) && peak > 0) observePeak(peak);
    if (kind === "result" && !result.failure) {
      result.activeName = null;
      if (caseDeadlineMs !== null) {
        caseDeadline = Infinity;
        scheduleDeadline();
      }
    }
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  child.stdout.on("data", chunk => {
    if (result.failure) return;
    try {
      const lines = decoder.decode(chunk, { stream: true }).split("\n");
      lines[0] = pending + lines[0];
      pending = lines.pop();
      for (const line of lines) {
        if (line.length > maxLine) return fail("invalid-output");
        receive(line);
        if (result.failure) return;
      }
      if (pending.length > maxLine) fail("invalid-output");
    } catch (error) { fail("invalid-output", error); }
  });
  Object.assign(result, await closed);
  signal?.removeEventListener("abort", cancel);
  clearInterval(sampler);
  clearTimeout(timer);
  checkDeadline(result.elapsedMs);
  if (!result.failure) {
    if (result.signal) fail("signal");
    else if (result.code !== 0) fail("exit");
    else {
      try {
        pending += decoder.decode();
        if (pending) receive(pending, result.elapsedMs);
      } catch (error) { fail("invalid-output", error); }
      if (result.activeName !== null) fail("missing-result");
      else if (!done) fail("missing-done");
      else if (rssMiB != null && !result.peakRssKiB) fail("monitor-error");
    }
  }
  return result;
}

function distribution(values) {
  values.sort((a, b) => a - b);
  const count = values.length;
  const mid = Math.floor(count / 2);
  return { count, sum: values.reduce((a, b) => a + b, 0),
    median: count ? (values[mid] + values[Math.floor((count - 1) / 2)]) / 2 : null,
    p95: values[Math.ceil(count * 0.95) - 1] ?? null, max: values.at(-1) ?? null };
}

const duration = value => Number.isFinite(value) && value >= 0;

function rejection(row, provider) {
  if (!row) return "missing";
  if (row.ok !== true) return validName(row.code) ? row.code : "failed";
  if (row.provider !== provider) return "unexpected-provider";
  if (typeof row.sha !== "string" || !/^[a-f0-9]{64}$/i.test(row.sha)) return "invalid-sha";
  if (![row.ms, row.prepMs, row.verifyMs].every(duration)
    || (row.joinMs != null && (!duration(row.joinMs) || row.joinMs > row.ms))) return "invalid-duration";
  const phases = row.stats?.phasesMs;
  if (row.stats != null) {
    if (!phases || typeof phases !== "object" || Array.isArray(phases)
      || !Object.keys(phases).length || row.joinMs == null) return "invalid-probe";
    if (!Object.values(phases).every(duration)) return "invalid-duration";
    if (Object.hasOwn(phases, "placeNetlistBusJoins") && phases.placeNetlistBusJoins !== row.joinMs) {
      return "invalid-probe";
    }
  }
  return null;
}

// One row per expected case, after retries have been reconciled. A plain
// timing has no Join probe, so it only contributes to the complete entry.
export function summarize(names, records, provider = DEFAULT_LAYOUT_PROVIDER_ID) {
  const rows = new Map();
  for (const name of names) {
    if (!validName(name) || rows.has(name)) throw new Error("Invalid or duplicate expected name");
    rows.set(name, null);
  }
  if (!rows.size) throw new Error("Empty case list");
  for (const row of records) {
    if (!rows.has(row?.name)) throw new Error("Unexpected result name");
    if (rows.get(row.name)) throw new Error("Duplicate result name");
    rows.set(row.name, row);
  }
  const timings = { ms: [], mainMs: [], joinMs: [], prepMs: [], verifyMs: [] };
  const failures = new Map(), phases = new Map(), missing = [];
  for (const [name, row] of rows) {
    const reason = rejection(row, provider);
    if (reason) {
      if (!row) missing.push(name);
      failures.set(reason, (failures.get(reason) ?? 0) + 1);
      continue;
    }
    for (const key of ["ms", "prepMs", "verifyMs"]) timings[key].push(row[key]);
    if (row.joinMs != null) {
      timings.joinMs.push(row.joinMs);
      timings.mainMs.push(row.ms - row.joinMs);
    }
    // Absent phases are unobserved, never zero-duration samples.
    for (const [phase, ms] of Object.entries(row.stats?.phasesMs ?? {})) {
      if (!phases.has(phase)) phases.set(phase, []);
      phases.get(phase).push(ms);
    }
  }
  const passed = timings.ms.length;
  return { total: rows.size, passed, failed: rows.size - passed, missing, failures: Object.fromEntries(failures),
    phasesMs: Object.fromEntries(Array.from(phases, ([name, values]) => [name, distribution(values)])),
    ...Object.fromEntries(Object.entries(timings).map(([key, values]) => [key, distribution(values)])) };
}
