import { markFailureOwned, ownFailureLocation } from "../foundation/failure_ownership.js";
import { requestWorker } from "../foundation/worker_request.js";
import { readErrorField } from "../foundation/log_details.js";

const ELK_RUNTIME_URL = new URL("../../vendor/elkjs-0.11.1/lib/elk.bundled.js", import.meta.url);
export const ELK_RUNTIME_LOAD_TIMEOUT_MS = 30000;

// Each request owns its ELK Worker. Cancelling one Compare side cannot
// terminate the other side or leave a stale Worker callback on a reused port.
export function createBrowserElkFactory(environment = globalThis, options = {}) {
  let pending;
  const timeoutMs = options.timeoutMs ?? ELK_RUNTIME_LOAD_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError("Invalid ELK runtime load timeout");
  if (options.createWorker || typeof environment.Worker === "function") {
    const createWorker = options.createWorker || (() => new Worker(new URL("./elk_worker.js", import.meta.url)));
    return async ({ signal, onProgress } = {}) => {
      checkCancelled(signal);
      return { layout: graph => layoutInWorker(graph, { signal, onProgress, createWorker, environment, timeoutMs }) };
    };
  }

  // Browsers without dedicated Worker support share the legacy script load.
  function load() {
    if (typeof environment.ELK === "function") return Promise.resolve(environment.ELK);
    if (pending) return pending;
    const operation = new Promise((resolve, reject) => {
      let script, timer, releaseLocation, settled = false;
      function onExecutionError(event) {
        if (event.filename !== script?.src ||
            (environment.document.currentScript && environment.document.currentScript !== script)) return;
        markFailureOwned(event);
        const error = runtimeError("Could not execute the offline ELK runtime", event.error ?? event,
          "ELK_RUNTIME_EXECUTION_FAILED");
        error.diagnostic = { ...error.diagnostic, eventType: "error", line: event.lineno, column: event.colno };
        finish(error);
      }
      function finish(error) {
        if (settled) return;
        settled = true;
        if (timer !== undefined) environment.clearTimeout(timer);
        environment.removeEventListener?.("error", onExecutionError, true);
        releaseLocation?.();
        if (script) {
          script.onload = script.onerror = null;
          script.remove();
        }
        if (error) reject(error);
        else resolve(environment.ELK);
      }
      try {
        if (!environment.document?.head) throw new Error("Browser document is unavailable");
        script = environment.document.createElement("script");
        markFailureOwned(script);
        script.src = ELK_RUNTIME_URL.href;
        script.async = true;
        releaseLocation = ownFailureLocation(environment, script.src);
        environment.addEventListener?.("error", onExecutionError, true);
        script.onload = () => finish(typeof environment.ELK === "function" ? null :
          runtimeError("Vendored ELK did not expose its constructor"));
        script.onerror = event => {
          const error = runtimeError("Could not load the offline ELK runtime", event?.error || event);
          error.diagnostic.eventType = String(event?.type || "error");
          finish(error);
        };
        timer = environment.setTimeout(() => finish(runtimeError("Offline ELK runtime loading timed out", undefined,
          "ELK_RUNTIME_LOAD_TIMEOUT")), timeoutMs);
        environment.document.head.appendChild(script);
      } catch (error) { finish(runtimeError("Could not initialize the offline ELK runtime", error)); }
    });
    pending = operation.catch(error => { pending = undefined; throw error; });
    return pending;
  }

  return async ({ signal } = {}) => {
    checkCancelled(signal);
    const Constructor = await waitForRuntime(load(), signal);
    checkCancelled(signal);
    return new Constructor();
  };
}

async function layoutInWorker(graph, { signal, onProgress, createWorker, environment, timeoutMs }) {
  checkCancelled(signal);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  let worker, loading = true, timedOut = false;
  const timer = environment.setTimeout(() => {
    timedOut = true;
    cancel();
  }, timeoutMs);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    worker = createWorker();
    const result = await requestWorker(worker, graph, {
      signal: controller.signal,
      onProgress(progress) {
        // The load deadline must never limit a legitimate long-running layout.
        if (progress.phase === "layout.elk") {
          loading = false;
          environment.clearTimeout(timer);
        }
        return onProgress?.(progress);
      }
    });
    checkCancelled(signal);
    return result;
  } catch (cause) {
    checkCancelled(signal);
    if (timedOut) throw runtimeError("Offline ELK runtime loading timed out", undefined, "ELK_RUNTIME_LOAD_TIMEOUT");
    if (!loading) throw cause;
    const name = readErrorField(cause, "name");
    let failure;
    if (!worker || name === "NetworkError" || name === "SecurityError") {
      failure = runtimeError("Could not load the offline ELK runtime", cause);
    } else if (readErrorField(cause, "code") === "ELK_CONSTRUCTOR_MISSING") {
      failure = runtimeError("Vendored ELK did not expose its constructor", cause);
    } else {
      failure = runtimeError("Could not execute the offline ELK runtime", cause, "ELK_RUNTIME_EXECUTION_FAILED");
    }
    failure.diagnostic.eventType = "error";
    const stack = readErrorField(cause, "stack");
    const source = typeof stack === "string" && stack.match(/elk\.bundled\.js:(\d+):(\d+)/);
    if (source) Object.assign(failure.diagnostic, { line: Number(source[1]), column: Number(source[2]) });
    throw failure;
  } finally {
    signal?.removeEventListener("abort", cancel);
    environment.clearTimeout(timer);
  }
}

function runtimeError(message, cause, code = "ELK_RUNTIME_LOAD_FAILED") {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  error.code = code;
  error.diagnostic = { assetPath: ELK_RUNTIME_URL.pathname };
  return error;
}

function checkCancelled(signal) {
  if (!signal?.aborted) return;
  const error = new Error("ELK runtime request cancelled");
  error.name = "AbortError";
  throw error;
}

function waitForRuntime(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const finish = (settle, value) => { signal.removeEventListener("abort", abort); settle(value); };
    const abort = () => {
      try { checkCancelled(signal); } catch (error) { finish(reject, error); }
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    promise.then(value => finish(resolve, value), error => finish(reject, error));
  });
}
