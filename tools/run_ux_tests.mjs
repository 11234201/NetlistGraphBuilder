import { execFileSync, spawn } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createProcessLog } from "../src/app/processLog.js";
import { aigBrowserFiles, selectAigBrowserSuites } from "./aig_browser_suites.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
export const uxSuites = Object.freeze([
  "workbench_activity", "continuous_search", "inspector_list_failure", "fanout_hub_inspection",
  "search_net_focus", "hierarchy_endpoint_search", "session_selection", "compare_sample_import",
  "local_import_batch", "drawer_keyboard", "keyboard_import", "json_attachment", "timing_occurrence",
  "compare_body_navigation", "pin_hierarchy_jump", "hierarchy_browsing", "golden_roundtrip",
  "session_recovery", "session_compare", "status_sources", "netlist_data_integrity", "log_feedback"
]);

// Normal timeouts go through runBrowserTest and await both shutdowns.
// Keep an independent watchdog for wedged scripts, including their server.
function terminate(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, timeout: 10000, stdio: "ignore" });
    } else process.kill(-child.pid, "SIGKILL");
  } catch { child.kill("SIGKILL"); }
}

function isTimeout(error) {
  return error?.code === "browser.timeout" || error?.name === "TimeoutError" ||
    (Array.isArray(error?.errors) && error.errors.some(isTimeout));
}

function execute({ cwd, directory, suite, file, budget, signal }) {
  return new Promise((resolve, reject) => {
    const fd = openSync(file, "wx");
    const env = { ...process.env, NGB_UX_CASE_TIMEOUT_MS: String(budget), NGB_LOG_DIR: join(directory, suite) };
    if (!env.NGB_CHROME && env.NGB_BROWSER_PATH) env.NGB_CHROME = env.NGB_BROWSER_PATH;
    let child;
    try {
      const script = aigBrowserFiles.get(suite) || suite + "_e2e.mjs";
      child = spawn(process.execPath, [join("tests", "e2e", script)], {
        cwd, env, stdio: ["ignore", fd, fd, "ipc"], detached: process.platform !== "win32", windowsHide: true
      });
    } finally { closeSync(fd); }
    let stage = "startup", failure, timedOut = false;
    child.on("message", message => {
      stage = message.stage;
      if (message.error) failure = message.error;
    });
    // Server startup and browser launch each allow 30 s. Cleanup may
    // require two 10 s waits if the server needs forced termination.
    const timer = setTimeout(() => { timedOut = true; terminate(child); }, budget + 90000);
    const abort = () => terminate(child);
    signal?.addEventListener("abort", abort, { once: true });
    child.once("error", error => { failure = error; });
    child.once("close", (exitCode, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (timedOut) failure = new Error("Browser suite exceeded its watchdog deadline");
      if (signal?.aborted) failure = signal.reason;
      if (exitCode !== 0 || stage !== "complete") {
        failure ||= new Error(`Browser suite stopped at ${stage} (${exitSignal || exitCode})`);
      }
      resolve({ stage, exitCode, exitSignal, error: failure, timedOut: timedOut || isTimeout(failure) });
    });
  });
}

export async function runUxTests({ cwd = root, suites = uxSuites, budget = 120000, signal, print = console.log } = {}) {
  if (!suites.length || new Set(suites).size !== suites.length || suites.some(name => !uxSuites.includes(name) && !aigBrowserFiles.has(name))) {
    throw new Error("Choose unique suite names from " + [...uxSuites, ...aigBrowserFiles.keys()].join(", "));
  }
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > 2147483647 - 90000) {
    throw new Error("NGB_UX_TIMEOUT_MS must be a positive integer within the timer range");
  }
  const base = join(cwd, "dc_runs");
  mkdirSync(base, { recursive: true });
  const directory = mkdtempSync(join(base, "ux-"));
  const log = createProcessLog();
  const report = { directory, budget, total: suites.length, passed: 0, failed: 0, timedOut: 0, results: [] };
  print("UX evidence", directory);
  for (const suite of suites) {
    if (signal?.aborted) break;
    const file = join(directory, suite + ".log");
    const start = performance.now();
    print("RUN", suite);
    const { error, stage, exitCode, exitSignal, timedOut } = await execute({ cwd, directory, suite, file, budget, signal })
      .catch(error => ({ stage: "startup", error }));
    const durationMs = Math.round(performance.now() - start);
    const status = timedOut ? "timeout" : error ? "failed" : "passed";
    const entry = { suite, status, stage, durationMs, file, exitCode, exitSignal };
    report.results.push(entry);
    if (error) {
      report.failed++;
      if (timedOut) report.timedOut++;
      log.append({ level: "error", phase: "launcher", message: "Browser UX suite failed",
        details: { operation: "test.ux", code: timedOut ? "ux.timeout" : "ux.failed", ...entry, error } });
      writeFileSync(join(directory, "failures.jsonl"), log.toJsonLines() + "\n");
    } else report.passed++;
    writeFileSync(join(directory, "report.json"), JSON.stringify(report, null, 2) + "\n");
    print(status.toUpperCase(), suite, stage, durationMs + "ms", file);
  }
  print(`UX ${report.passed}/${report.total} passed, ${report.failed} failed (${report.timedOut} timed out)`);
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const stop = new AbortController();
  const abort = () => stop.abort(new Error("Browser UX run interrupted"));
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  try {
    const args = process.argv.slice(2);
    const names = args[0] === "--aig" ? selectAigBrowserSuites(args.slice(1)) : args;
    const report = await runUxTests({ suites: names.length ? names : uxSuites, signal: stop.signal,
      budget: Number(process.env.NGB_UX_TIMEOUT_MS ?? 120000) });
    if (stop.signal.aborted || report.passed !== report.total) process.exitCode = 1;
  } finally {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
}
