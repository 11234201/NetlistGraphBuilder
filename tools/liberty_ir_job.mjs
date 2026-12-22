import { Worker } from "node:worker_threads";
import { failure } from "./workbench_files.mjs";
import { readErrorField, registerDiagnosticErrorSnapshot, sanitizeLogDetails } from "../src/foundation/log_details.js";
import { restoreWorkerError, serializeWorkerError } from "../src/foundation/worker_error.js";

const projectUrl = new URL("../", import.meta.url).href;

// Keep the original exception for the host log. Only the bounded diagnostic
// crosses the connection, with source locations relative to the application.
export function libraryInputError(error, name) {
  function redact(value, original) {
    if (typeof value === "string") return value.replaceAll(projectUrl, "ngb:/");
    if (value && typeof value === "object") {
      // A native diagnostic can be truncated in the middle of its quoted
      // path. Replace its full header, including in nested I/O failures.
      if (typeof readErrorField(original, "path") === "string") {
        const header = value.name + ": " + readErrorField(original, "message");
        const frames = typeof value.stack === "string" && value.stack.startsWith(header) ? value.stack.slice(header.length) : "";
        value.message = "Cannot read " + name;
        value.stack = (value.name || "Error") + ": " + value.message + frames;
        delete value.path;
      }
      for (const key of Object.keys(value)) value[key] = redact(value[key], readErrorField(original, key));
    }
    return value;
  }
  const diagnostic = sanitizeLogDetails(redact(serializeWorkerError(error), error));
  if (error && typeof error === "object") registerDiagnosticErrorSnapshot(error, diagnostic);
  const reply = failure(diagnostic.code || "COMMAND_FAILED", diagnostic.message, { inputDiagnostic: diagnostic });
  registerDiagnosticErrorSnapshot(reply, diagnostic);
  return reply;
}

// Development transport. Each attachment belongs to one granted job. Do not
// retain a cross-page model, a path to reopen, or an unbounded queue of frames.
const progressIntervalMs = 500;
const maxWorkers = 4;
export function createLibertyIrPool({ idleMs = 45_000 } = {}) {
  const active = new Set();
  return function attach(input, id, compressed, kind = "liberty", target) {
    let worker, closed = false, next = 0, previous, ready, problem, wake, lease;
    let reading = false, released = false;
    let progress = { phase: "read", bytes: 0 };
    function stop() {
      const running = worker;
      worker = null;
      if (running) void running.terminate().catch(() => {}).finally(() => active.delete(running));
      if (!released) {
        released = true;
        try { void Promise.resolve(input.close()).catch(() => {}); }
        catch { /* Cleanup cannot replace a result or its error. */ }
      }
      wake?.();
    }
    function fail(error) {
      if (problem || closed) return;
      problem = error;
      clearTimeout(lease);
      previous = ready = null;
      stop();
    }
    // Start on demand, not at batch grant. An earlier library may legitimately
    // take longer than the lease. Page heartbeats alone can't pin a worker.
    function touch() {
      if (lease) lease.refresh();
      else {
        lease = setTimeout(() => fail(failure("INPUT_EXPIRED", "Library transfer expired")), idleMs);
        lease.unref();
      }
    }
    function start() {
      if (active.size >= maxWorkers) throw failure("QUEUE_FULL", "All library parsers are busy");
      const running = new Worker(new URL("./liberty_ir_worker.mjs", import.meta.url), {
        workerData: { id, name: input.name, size: input.size, compressed, kind, target },
        resourceLimits: { maxOldGenerationSizeMb: 1024 }
      });
      worker = running;
      active.add(running);
      running.on("error", error => { if (worker === running) fail(error); });
      running.on("exit", () => {
        active.delete(running);
        if (worker === running) fail(failure("INPUT_WORKER_EXIT", "Library parser exited without a result"));
      });
      running.on("message", async packet => {
        if (worker !== running) return;
        try {
          if (Object.hasOwn(packet, "read")) {
            const bytes = await input.readBytes(packet.read);
            if (worker === running) running.postMessage(bytes, [bytes.buffer]);
          } else if (packet.progress) progress = packet.progress;
          else if (packet.error) fail(restoreWorkerError(packet.error));
          else {
            ready = packet.frame;
            if (ready.done) stop();
            else wake?.();
          }
        } catch (error) { fail(error); }
      });
    }
    function checkActive() {
      if (closed) throw failure("CANCELLED", "Library import cancelled");
      if (problem) throw problem;
    }
    async function consume() {
      if (!worker && !ready) start();
      touch();
      if (!ready && !problem) {
        await new Promise(resolve => {
          const timer = setTimeout(() => wake(), progressIntervalMs);
          wake = () => { clearTimeout(timer); wake = null; resolve(); };
        });
      }
      checkActive();
      if (!ready) return { pending: true, progress };
      if ((!next || ready.done) && input.verifyUnchanged) {
        try { await input.verifyUnchanged(); }
        catch (error) { fail(error); }
        checkActive();
      }
      previous = ready;
      ready = null;
      next++;
      if (!previous.done) worker.postMessage(next);
      return { frame: previous };
    }
    async function readFrame(index) {
      if (!Number.isSafeInteger(index) || index < 0)
        throw failure("INVALID_ARGUMENT", "Invalid result frame index");
      if (closed) throw failure("INVALID_STATE", "Library result unavailable");
      if (problem) throw problem;
      if (previous?.index === index) return { frame: previous };
      if (reading) throw failure("INVALID_STATE", "Library result unavailable");
      if (index !== next || previous?.done) throw failure("INVALID_ARGUMENT", "Unexpected result frame index");
      reading = true;
      try { return await consume(); }
      finally { reading = false; }
    }
    return { name: input.name, size: input.size, readFrame, close() {
      closed = true;
      clearTimeout(lease);
      previous = ready = null;
      stop();
    } };
  };
}
