import { restoreWorkerError, serializeWorkerError } from "./worker_error.js";

export function workerAbortError() {
  return Object.assign(new Error("Worker operation cancelled"), { name: "AbortError" });
}

// Only snapshots with read-only Map/Set proxies need a second pass. Keep
// aliases and own keys (including "__proto__") through that conversion.
export function workerData(value, seen = new WeakMap()) {
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);
  if (value instanceof Map || value instanceof Set) {
    const copy = value instanceof Map ? new Map() : new Set();
    seen.set(value, copy);
    if (value instanceof Map) for (const [k, item] of value) copy.set(k, workerData(item, seen));
    else for (const item of value) copy.add(workerData(item, seen));
    return copy;
  }
  if (!Array.isArray(value) && ![null, Object.prototype].includes(Object.getPrototypeOf(value))) return value;
  const copy = Array.isArray(value) ? new Array(value.length) : Object.create(null);
  seen.set(value, copy);
  for (const key of Object.keys(value)) copy[key] = workerData(value[key], seen);
  return copy;
}

function post(port, data) {
  try { port.postMessage(data); }
  catch (error) {
    if (error?.name !== "DataCloneError") throw error;
    port.postMessage(workerData(data));
  }
}

let nextId = 0;
// One outstanding operation per worker. Only a successful reply permits reuse.
export function requestWorker(worker, request, { signal, onProgress, keepAlive = false } = {}) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    let settled = false;
    let phase;
    function finish(callback, value) {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", cancel);
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      if (!keepAlive || callback === reject) {
        try { worker.terminate(); } catch { /* Preserve the original outcome. */ }
      }
      callback(value);
    }
    const cancel = () => finish(reject, workerAbortError());
    const fail = error => {
      if (phase && Object.isExtensible(error)) error.workerPhase = phase;
      finish(reject, error);
    };
    if (signal?.aborted) { cancel(); return; }
    signal?.addEventListener("abort", cancel, { once: true });
    worker.onerror = event => {
      event.preventDefault?.();
      const error = new Error(event.message || "Worker failed", { cause: event.error });
      error.diagnostic = { filename: event.filename, line: event.lineno, column: event.colno };
      fail(error);
    };
    worker.onmessageerror = () => fail(new Error("Invalid Worker response"));
    worker.onmessage = ({ data }) => {
      if (settled || (Number.isSafeInteger(data?.id) && data.id < id)) return;
      if (data?.error && typeof data.error.message === "string") {
        fail(restoreWorkerError(data.error));
      } else if (data?.id !== id) worker.onmessageerror();
      else if (typeof data.progress?.phase === "string") {
        phase = data.progress.phase;
        try { Promise.resolve(onProgress?.(data.progress)).catch(() => {}); } catch { /* Observer only. */ }
      } else if (Object.hasOwn(data, "result")) finish(resolve, data.result);
      else worker.onmessageerror();
    };
    try { post(worker, { id, request }); } catch (error) { fail(error); }
  });
}

export function serveWorker(port, run) {
  port.onmessage = async ({ data: { id, request } }) => {
    try {
      const result = await run(request, progress => port.postMessage({ id, progress }));
      post(port, { id, result });
    } catch (error) {
      port.postMessage({ id, error: serializeWorkerError(error) });
    }
  };
  port.onmessageerror = () => port.postMessage({ error: serializeWorkerError(new Error("Invalid Worker request")) });
}
