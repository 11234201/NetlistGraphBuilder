import { restoreWorkerError, serializeWorkerError } from "./worker_error.js";
import { createWorkerMessageReader, workerMessageChunks } from "./worker_reply_chunks.js";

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
export function requestWorker(worker, request, { signal, onProgress, keepAlive = false, streamRequest = false } = {}) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    let settled = false;
    let phase;
    let readChunk;
    let writing = streamRequest ? { chunks: workerMessageChunks(request), index: 0 } : null;
    function finish(callback, value) {
      if (settled) return;
      settled = true;
      readChunk = null;
      writing = null;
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
    // Keep at most one request fragment in flight. None of the UI's buffers
    // change ownership. Only a complete request can start a computation.
    function sendRequestChunk(index) {
      try {
        if (!writing || index !== writing.index) throw new Error("Unexpected Worker request acknowledgement");
        const { done, value: { tokens } } = writing.chunks.next();
        if (done) writing = null;
        else writing.index++;
        worker.postMessage({ id, requestChunk: { index, done, tokens } });
      } catch (error) {
        if (Object.isExtensible(error) && !error.diagnostic) error.diagnostic = { operation: "worker.request", chunkIndex: index };
        fail(error);
      }
    }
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
      else if (data.nextRequestChunk !== undefined) sendRequestChunk(data.nextRequestChunk);
      else if (writing) worker.onmessageerror();
      else if (data.chunk) {
        try {
          readChunk ??= createWorkerMessageReader();
          const result = readChunk(data.chunk);
          if (data.chunk.done) finish(resolve, result);
          else worker.postMessage({ id, nextChunk: data.chunk.index + 1 });
        } catch (error) { fail(error); }
      } else if (readChunk) worker.onmessageerror();
      else if (typeof data.progress?.phase === "string") {
        phase = data.progress.phase;
        try { Promise.resolve(onProgress?.(data.progress)).catch(() => {}); } catch { /* Observer only. */ }
      } else if (Object.hasOwn(data, "result")) finish(resolve, data.result);
      else worker.onmessageerror();
    };
    if (writing) sendRequestChunk(0);
    else try { post(worker, { id, request }); } catch (error) { fail(error); }
  });
}

export function serveWorker(port, run, { replyPlan } = {}) {
  let pending, incoming;
  function sendChunk() {
    const { id, index, chunks } = pending;
    const { done, value: { tokens, transfer } } = chunks.next();
    port.postMessage({ id, chunk: { index, done, tokens } }, transfer);
    if (done) pending = null;
    else pending.index++;
  }
  port.onmessage = async ({ data: { id, request, requestChunk, nextChunk } }) => {
    try {
      if (requestChunk || incoming) {
        incoming ??= { id, read: createWorkerMessageReader("request") };
        if (incoming.id !== id || !requestChunk || pending) throw new Error("Unexpected Worker request chunk");
        request = incoming.read(requestChunk);
        if (!requestChunk.done) return port.postMessage({ id, nextRequestChunk: requestChunk.index + 1 });
        incoming = null;
      }
      if (nextChunk !== undefined) {
        if (pending?.id !== id || pending.index !== nextChunk) throw new Error("Unexpected Worker chunk request");
        return sendChunk();
      }
      const result = await run(request, progress => port.postMessage({ id, progress }));
      const plan = replyPlan?.(result);
      if (!plan) return post(port, { id, result });
      let initialError;
      if (!plan.stream) {
        try { return port.postMessage({ id, result }, plan.transfer); }
        catch (error) {
          // A clone can fail even below the estimate. Never deep-copy and
          // resend a rejected workspace in one allocation.
          if (error?.name !== "DataCloneError") throw error;
          initialError = serializeWorkerError(error);
        }
      }
      pending = { id, index: 0, chunks: workerMessageChunks(result, plan.transfer), initialError };
      sendChunk();
    } catch (error) {
      const snapshot = serializeWorkerError(error);
      if (pending && pending.id === id) {
        snapshot.diagnostic ??= { operation: "worker.reply", chunkIndex: pending.index, initialError: pending.initialError };
      }
      if (incoming) snapshot.diagnostic ??= { operation: "worker.request", chunkIndex: requestChunk?.index };
      incoming = null;
      pending = null;
      port.postMessage({ id, error: snapshot });
    }
  };
  port.onmessageerror = () => port.postMessage({ error: serializeWorkerError(new Error("Invalid Worker request")) });
}
