import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { registerDiagnosticErrorSnapshot } from "../src/foundation/log_details.js";
import { openLargeCorpusIndex } from "./large_corpus_provider.mjs";

const script = fileURLToPath(new URL("./index_hierarchy.py", import.meta.url));
const fail = (message, cause) => Object.assign(new Error(message, { cause }), { code: "hierarchy.index-failed" });

function processFailure(message, cause) {
  // V8 may include an executable path or the original JSON in the first line.
  registerDiagnosticErrorSnapshot(cause, { name: cause.name, code: cause.code, message,
    stack: cause.stack?.split("\n").filter(line => /^\s+at /.test(line)).join("\n") });
  return fail(message, cause);
}

function summary(line, phase, top) {
  let row;
  try { row = JSON.parse(line); }
  catch (error) { throw processFailure("Invalid background hierarchy index result", error); }
  if (row?.phase !== phase || row.topModule !== top || !/^[a-f0-9]{64}$/.test(row.sha256) ||
      !Number.isSafeInteger(row.expandedCells) || row.expandedCells < 0 ||
      !Number.isSafeInteger(row.modules) || !Number.isSafeInteger(row.reachableModules) ||
      row.reachableModules < 2 || row.reachableModules > row.modules)
    throw fail("Invalid background hierarchy index result");
  return row;
}

// Neither the GUI nor the HTTP loop performs a Verilog scan. Keep the two
// databases alive across the handoff so an in-flight directory read can end.
export function startGateIndex({ netlist, output, top, liberty, designId, signal,
  python = process.env.NGB_PYTHON || (process.platform === "win32" ? "python" : "python3") }) {
  if (!Array.isArray(liberty) || !liberty.length || ![python, netlist, output, top, ...liberty].every(
        value => typeof value === "string" && value.length && !value.includes("\0")))
    throw fail("Invalid background hierarchy index configuration");
  const first = Promise.withResolvers(), adapters = [], env = { ...process.env };
  delete env.NGB_PROVIDER_TOKEN;
  const child = spawn(python, ["-B", script, resolve(netlist), resolve(output), "--top=" + top,
    ...liberty.map(path => "--lib=" + path)], { windowsHide: true, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "", rejected, directory, closing;
  const stop = error => {
    rejected ||= error;
    child.kill("SIGKILL");
  };
  const cancel = () => stop(Object.assign(new Error("Index stopped"), { code: "CANCELLED" }));
  const limit = setTimeout(() => stop(fail("Indexing deadline exceeded")), 120000);
  const exited = new Promise((resolve, reject) => {
    child.once("error", error => { rejected ||= processFailure("Could not launch the Python indexer", error); });
    for (const stream of [child.stderr, child.stdout])
      stream.on("error", error => stop(processFailure("Could not read the Python indexer response", error)));
    child.once("close", (code, reason) => {
      clearTimeout(limit);
      signal?.removeEventListener("abort", cancel);
      if (rejected) return reject(rejected);
      if (code === 0 && directory) return resolve();
      let cause = { name: "Python", code, reason };
      try {
        const detail = JSON.parse(stderr);
        if (detail?.operation === "hierarchy.index" && Array.isArray(detail.stack)) cause = detail;
      } catch { /* Never include raw stderr in a diagnostic. */ }
      reject(fail("Background hierarchy indexing failed", cause));
    });
  });
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  async function open(row) {
    const indexPath = join(output, row.phase + ".sqlite");
    const entry = { name: designId, topModule: top, hierarchical: true,
      sha256: row.sha256, expectedMinCells: row.expandedCells };
    const adapter = await openLargeCorpusIndex({ indexPath, entry });
    adapters.push(adapter);
    if (adapter.expandedCells !== row.expandedCells) throw fail("Index size mismatch");
    return { ...row, indexPath, name: designId, adapter };
  }
  child.stderr.setEncoding("utf8").on("data", chunk => {
    if (stderr.length + chunk.length > 16384) stop(fail("Unexpected index diagnostics size"));
    else stderr += chunk;
  });
  child.stdout.setEncoding("utf8").on("data", chunk => {
    if (stdout.length + chunk.length > 16384) return stop(fail("Unexpected index response size"));
    stdout += chunk;
    const end = stdout.indexOf("\n");
    if (!directory && end >= 0) {
      try {
        directory = summary(stdout.slice(0, end), "directory", top);
        stdout = stdout.slice(end + 1);
        first.resolve(open(directory).catch(error => { stop(error); throw error; }));
      } catch (error) { stop(error); }
    }
  });
  const indexed = exited.then(async () => {
    await first.promise;
    const full = summary(stdout, "indexed", top);
    for (const key of ["sha256", "expandedCells", "modules", "reachableModules"])
      if (full[key] !== directory[key]) throw fail("Index changed after the initial hierarchy scan");
    return open(full);
  });
  indexed.catch(first.reject);
  first.promise.catch(() => {});
  async function closeAdapters() {
    cancel();
    await Promise.allSettled([first.promise, indexed]);
    const results = await Promise.allSettled(adapters.map(async adapter => adapter.close()));
    const failure = results.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
  }
  return { directory: first.promise, indexed, close: () => closing ??= closeAdapters() };
}
