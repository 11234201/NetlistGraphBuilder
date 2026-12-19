import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { normalizeProviderParams, PROVIDER_LIMITS } from "../src/contracts/data_provider.js";
import { registerDiagnosticErrorSnapshot } from "../src/foundation/log_details.js";

const script = fileURLToPath(new URL("./hierarchy_timing.tcl", import.meta.url));
const context = Object.freeze({ corner: "typical", mode: "setup", unit: "ns" });
const pinLimit = 16384;
const encode = value => Buffer.from(value, "utf8").toString("hex");
function decode(value) {
  if (typeof value !== "string" || !value.length || value.length % 2 || !/^[0-9a-f]+$/i.test(value)) throw invalid();
  const decoded = Buffer.from(value, "hex").toString("utf8");
  if (encode(decoded) !== value.toLowerCase()) throw invalid();
  return decoded;
}
const failure = (code, message, cause) => Object.assign(new Error(message, { cause }), { code });
const cancelled = () => failure("CANCELLED", "OpenSTA operation cancelled");
const missing = () => failure("OBJECT_NOT_FOUND", "Unknown OpenSTA timing context or occurrence");
const invalid = cause => failure("PROVIDER_UNREACHABLE", "OpenSTA connection failed", cause);
const budget = () => failure("BUDGET_EXCEEDED", "OpenSTA module pin or response limit exceeded");

function processFailure(cause) {
  // Node's native error message and first stack line can include private paths.
  registerDiagnosticErrorSnapshot(cause, { name: cause.name, code: cause.code, message: "OpenSTA process or input failed",
    stack: cause.stack?.split("\n").filter(line => /^\s+at /.test(line)).join("\n") });
  return invalid(cause);
}

async function sha256(path, signal) {
  const hash = createHash("sha256");
  try { for await (const chunk of createReadStream(path, { signal })) hash.update(chunk); }
  catch (error) { throw processFailure(error); }
  return hash.digest("hex");
}

function pinRecord(fields, scope) {
  const [cell, pin, a, r, s] = fields;
  const canonicalId = decode(cell), terminalId = decode(pin);
  const escaped = !/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(canonicalId);
  const arrival = Number(a), required = Number(r), slack = Number(s);
  if (fields.length !== 5 || !a || !r || !s || ![arrival, required, slack].every(Number.isFinite))
    throw invalid();
  return { objectRef: { kind: "pin", canonicalId, escaped, displayName: escaped ? "\\" + canonicalId + " " : canonicalId,
    terminalId, signalSpan: null, moduleName: scope.moduleName, occurrencePath: scope.occurrencePath },
    arrival, required, slack };
}

// One engine owns the linked design for the lifetime of the provider. Consume
// each reply through DONE even after a client cancels so Compare sides cannot
// read another request's pins. Only the startup frame can specify input files.
function engine(binary, signal) {
  const env = { ...process.env };
  delete env.NGB_PROVIDER_TOKEN;
  const child = spawn(binary, ["-no_init", "-no_splash", "-threads", "2", "-exit", script],
    { windowsHide: true, env, stdio: ["pipe", "pipe", "pipe"] });
  const exited = Promise.withResolvers();
  let active, stopped, warnings = 0;
  const queue = [];
  function stop(error) {
    if (stopped) return;
    stopped = error;
    signal?.removeEventListener("abort", close);
    child.kill("SIGKILL");
    if (active) finish(error);
    for (const job of queue.splice(0)) {
      clearTimeout(job.timer);
      job.reject(error);
    }
  }
  function close() { stop(cancelled()); return exited.promise; }
  function pump() {
    if (stopped || active || !queue.length) return;
    active = queue.shift();
    child.stdin.write(active.line + "\n");
  }
  function finish(error, result) {
    const job = active;
    active = null;
    clearTimeout(job.timer);
    if (error) job.reject(error);
    else job.resolve(result);
    pump();
  }
  function request(line, scope, requestSignal) {
    if (stopped) return Promise.reject(stopped);
    if (requestSignal?.aborted) return Promise.reject(cancelled());
    if (queue.length >= 8) return Promise.reject(failure("PROVIDER_BUSY", "OpenSTA request queue is full"));
    const job = { ...Promise.withResolvers(), line, scope, records: [], remaining: PROVIDER_LIMITS.maxTotalCharacters };
    function discard(error) {
      const index = queue.indexOf(job);
      if (index >= 0) {
        queue.splice(index, 1);
        clearTimeout(job.timer);
      }
      job.discard = error;
      job.reject(error);
    }
    // Count queued time against the same deadline. A queued job has sent
    // nothing and can expire without interrupting the active engine frame.
    job.timer = setTimeout(() => {
      const error = failure("PROVIDER_TIMEOUT", "OpenSTA deadline exceeded");
      if (job === active) stop(error);
      else discard(error);
    }, scope ? 15000 : 300000);
    const abort = () => discard(cancelled());
    requestSignal?.addEventListener("abort", abort, { once: true });
    queue.push(job);
    pump();
    return job.promise.finally(() => requestSignal?.removeEventListener("abort", abort));
  }
  function receive(line) {
    if (stopped) return;
    if (line.startsWith("Warning:")) warnings++;
    if (!line.startsWith("NGB ")) return;
    const [, kind, ...fields] = line.split(" ");
    if (kind === "FAILED") {
      const stage = ["startup", "liberty", "verilog", "link", "sdc", "setup", "query"].includes(fields[0])
        ? fields[0] : "unknown";
      const code = ["unresolved-design", "no-clocks", "no-paths"].includes(fields[1]) ? fields[1] : "command-failed";
      const line = Number(fields[2]);
      throw failure("PROVIDER_UNREACHABLE", "OpenSTA failed at " + stage + " (" + code + ")", {
        name: "OpenSTA", stage, code, warnings, ...(Number.isSafeInteger(line) && line > 0 && { line })
      });
    }
    if (!active) throw invalid();
    if (!active.scope) {
      const version = decode(fields[0]), clockCount = Number(fields[1]), worstSlackNs = Number(fields[2]);
      if (kind !== "READY" || fields.length !== 3 || !fields[2] || !Number.isSafeInteger(clockCount) || clockCount < 1 ||
          !Number.isFinite(worstSlackNs)) throw invalid();
      return finish(null, { version, clockCount, worstSlackNs, warnings });
    }
    if (kind === "PIN") {
      if (active.discard) return;
      const { moduleName, occurrencePath } = active.scope;
      active.remaining -= line.length + moduleName.length + occurrencePath.reduce((sum, id) => sum + id.length, 0);
      if (active.remaining < 0 || active.records.length >= pinLimit) active.discard = budget();
      else active.records.push(pinRecord(fields, active.scope));
      return;
    }
    if (kind !== "DONE" || fields.length !== 1) throw invalid();
    if (fields[0] === "BUDGET_EXCEEDED") return finish(budget());
    if (fields[0] === "OBJECT_NOT_FOUND") return finish(missing());
    if (fields[0] !== "OK") throw invalid();
    finish(active.discard, active.records);
  }
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => { try { receive(line); } catch (error) { stop(error); } });
  // OpenSTA diagnostics can contain source text. The Tcl driver reports the
  // failing stage. Keep process output out of RPC errors and terminal logs.
  child.stderr.resume();
  for (const stream of [child, child.stdin, child.stderr, lines])
    stream.on("error", error => stop(processFailure(error)));
  child.once("close", (code, reason) => {
    stop(invalid({ code, reason }));
    exited.resolve();
  });
  signal?.addEventListener("abort", close, { once: true });
  if (signal?.aborted) close();
  return { request, close, exited: exited.promise.then(() => stopped) };
}

export async function createHierarchyTiming({ netlist, top, liberty, sdc, indexReady, signal, log,
  designId, sta = process.env.NGB_STA_BINARY || "sta" }) {
  if (signal?.aborted) throw cancelled();
  const started = performance.now(), staRunId = "opensta-" + randomUUID();
  const libs = Array.isArray(liberty) ? liberty : [liberty];
  if (!libs.length || ![netlist, top, sdc, sta, ...libs].every(value =>
    typeof value === "string" && value.length && !value.includes("\0")))
    throw failure("hierarchy.invalid-input", "OpenSTA requires a netlist, top, Liberty and SDC");
  designId ??= basename(netlist, extname(netlist));
  const frame = [top, ...[netlist, sdc, ...libs].map(file => resolve(file))].map(encode).join(" ");
  const worker = engine(sta, signal);
  const reading = new AbortController();
  const readSignal = signal ? AbortSignal.any([signal, reading.signal]) : reading.signal;
  try {
    // The launcher owns once-only failure logging for startup and each RPC.
    const [stats, netlistSha256, index] = await Promise.race([
      Promise.all([worker.request(frame), sha256(netlist, readSignal), indexReady]),
      worker.exited.then(error => { throw error; })
    ]);
    if (signal?.aborted) throw cancelled();
    if (index && (index.sha256 !== netlistSha256 || index.topModule !== top || index.name !== designId))
      throw failure("hierarchy.sta-mismatch", "The gate index and timing inputs do not match");
    const info = { ...stats, staRunId, designId, revision: 1, top, netlistSha256,
      libraryCount: libs.length, elapsedMs: performance.now() - started };
    try { log?.write(info.warnings ? "warning" : "info", "hierarchy.sta-ready", "OpenSTA setup complete", info, false); }
    catch { /* Optional diagnostics. */ }
    async function dispatch(params, requestSignal) {
      const p = normalizeProviderParams("timing.getOverlay", params);
      if (signal?.aborted || requestSignal?.aborted) throw cancelled();
      if (p.designId !== designId || p.revision !== info.revision)
        throw failure("STALE_REVISION", "Unknown OpenSTA design revision");
      const { moduleName, occurrencePath, rootModuleName = occurrencePath.length ? top : moduleName } = p;
      if (p.corner !== context.corner || p.mode !== context.mode ||
          p.scope !== (occurrencePath.length ? "occurrence" : "module")) throw missing();
      index?.adapter?.checkScope(p);
      const overlay = { designId, sourceRevision: info.revision, rootModuleName, moduleName,
        occurrencePath, staRunId, ...context, records: [], paths: [] };
      // A standalone child definition has no physical instance binding.
      if (rootModuleName !== top) {
        if (occurrencePath.length || rootModuleName !== moduleName) throw missing();
        return overlay;
      }
      const line = [pinLimit, encode(moduleName), ...occurrencePath.map(encode)].join(" ");
      overlay.records = await worker.request(line, p, requestSignal);
      return overlay;
    }
    return { info, timingContexts: [context], dispatch, close: worker.close };
  } catch (error) {
    reading.abort();
    await worker.close();
    if (signal?.aborted) throw cancelled();
    throw error;
  }
}
