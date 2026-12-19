import { execFile } from "node:child_process";
import { link, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { registerDiagnosticErrorSnapshot } from "../../src/foundation/log_details.js";

const execute = promisify(execFile);
const script = fileURLToPath(new URL("../../tools/index_large_corpus.py", import.meta.url));
const maxBuffer = 16 * 1024;
const failure = (code, message, cause) => Object.assign(new Error(message, { cause }), {
  code, diagnostic: { operation: "corpus.index", designId: "bp_quad", code }
});

// execFile errors can contain the command, input paths and arbitrary stderr.
// Only forward the indexer's bounded diagnostic to the scenario's log owner.
function processFailure(error) {
  let diagnostic;
  try { diagnostic = JSON.parse(error.stderr); } catch { /* No structured Python failure. */ }
  const python = diagnostic?.operation === "corpus.index" && diagnostic.code === "corpus.index-failed"
    ? diagnostic.error : null;
  registerDiagnosticErrorSnapshot(error, {
    name: python?.name || error.name, code: error.code, signal: error.signal,
    message: python?.message || "Index process failed", stack: python?.stack
  });
  return failure("corpus.index-failed", "Could not build the bp_quad hierarchy index", error);
}

function counts(stdout) {
  let result;
  try { result = JSON.parse(stdout); } catch { /* Never quote the response in an error. */ }
  const { name, sha256, topModule, expandedCells, modules, reachableModules, boundaries } = result || {};
  if (name !== "bp_quad" || !/^[a-f0-9]{64}$/.test(sha256) || typeof topModule !== "string" || !topModule ||
      !Number.isSafeInteger(expandedCells) || expandedCells < 1_000_000 ||
      !Number.isSafeInteger(modules) || !Number.isSafeInteger(reachableModules) ||
      reachableModules < 2 || reachableModules > modules || !boundaries || typeof boundaries !== "object" ||
      Array.isArray(boundaries) || Object.entries(boundaries).some(([key, n]) =>
        !["assigns", "unknownDirections", "nonScalarOrConstant"].includes(key) || !Number.isSafeInteger(n) || n < 0))
    throw failure("corpus.index-mismatch", "Invalid bp_quad hierarchy index counts");
  return { name, sha256, topModule, expandedCells, modules, reachableModules, boundaries };
}

export function startHierarchyIndex({ manifest, output, report, liberty = process.env.NGB_LARGE_LIBERTY,
  python = process.env.NGB_PYTHON || (process.platform === "win32" ? "python" : "python3"), timeoutMs = 600_000 }) {
  const progress = report.backgroundIndex = { started: performance.now(), status: "running" };
  let child, stopped, publishing = false;
  function stop(reason) {
    if (stopped || publishing || progress.status !== "running") return;
    stopped = reason;
    child?.kill("SIGKILL");
  }
  async function build() {
    if (!liberty) throw failure("corpus.missing-liberty", "Set NGB_LARGE_LIBERTY for the cold index build");
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2 ** 31 - 1)
      throw failure("corpus.invalid-timeout", "Invalid index time limit");
    const indexPath = join(output, "bp_quad.sqlite");
    // Keep even the Python temporary database private so a killed process
    // cannot leave partial files or overwrite a previous benchmark.
    const work = await mkdtemp(join(output, ".hierarchy-"));
    const staged = join(work, "bp_quad.sqlite");
    const timer = setTimeout(() => stop(failure("corpus.index-timeout", "Hierarchy index timed out")), timeoutMs);
    try {
      if (stopped) throw stopped;
      const task = execute(python, ["-B", script, manifest, "bp_quad", staged, "--lib", liberty],
        { windowsHide: true, maxBuffer, killSignal: "SIGKILL" });
      child = task.child;
      const { stdout } = await task.catch(error => { throw stopped || processFailure(error); });
      if (stopped) throw stopped;
      const summary = counts(stdout);
      publishing = true;
      await link(staged, indexPath);
      Object.assign(progress, summary);
      return { indexPath, ...summary };
    } finally {
      clearTimeout(timer);
      child = null;
      try { await rm(work, { recursive: true, force: true }); }
      catch (error) {
        if (progress.expandedCells) throw error;
        progress.cleanupCode = error.code || "corpus.cleanup-failed";
      }
    }
  }
  const done = build().then(result => {
    progress.status = "completed";
    return result;
  }, error => {
    const reason = error.diagnostic ? error : processFailure(error);
    progress.code = reason.code;
    progress.status = reason.name === "AbortError" ? "cancelled" : reason.code === "corpus.index-timeout" ? "timed-out" : "failed";
    throw reason;
  }).finally(() => {
    progress.completed = performance.now();
    progress.elapsedMs = progress.completed - progress.started;
  });
  // The caller awaits this only after browser pairing and Shell startup.
  const settled = done.catch(() => {});
  return { done, async close() {
    stop(Object.assign(failure("CANCELLED", "Hierarchy index cancelled"), { name: "AbortError" }));
    await settled;
  } };
}
