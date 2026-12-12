import { layoutGraph } from "./anchor_layered/index.js";
import { checkCancelled } from "./anchor_layered/protocol.js";
import { notifyLayoutProgress } from "./anchor_layered/progress.js";

import { restoreWorkerError } from "../foundation/worker_error.js";

// Browser jobs own a dedicated worker so abort can interrupt a synchronous
// phase. CLI/research callers retain phase hooks and an in-process fallback.
export function executeNativeLayout(input, options = {}, workerFactory = defaultWorkerFactory) {
  checkCancelled(options.signal);
  if (options.onPhase || options.yieldControl || !workerFactory) {
    return layoutGraph(input, { ...options, yieldControl: options.yieldControl || createHostYield() });
  }
  return new Promise((resolve, reject) => {
    let worker;
    let settled = false;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      try {
        options.signal?.removeEventListener("abort", abort);
        if (worker) {
          worker.onmessage = worker.onerror = worker.onmessageerror = null;
          worker.terminate();
        }
      } finally {
        settle(value);
      }
    };
    const abort = () => {
      const error = new Error("Layout cancelled");
      error.name = "AbortError";
      finish(reject, error);
    };
    try {
      worker = workerFactory();
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) { abort(); return; }
      worker.onmessage = ({ data }) => {
        if (settled) return;
        if (data?.error && typeof data.error.message === "string") finish(reject, restoreWorkerError(data.error));
        else if (data?.result && typeof data.result === "object") finish(resolve, data.result);
        else if (typeof data?.progress?.phase === "string") notifyLayoutProgress(options.onProgress, data.progress);
        else finish(reject, new Error("Invalid native layout worker response"));
      };
      worker.onerror = (event) => {
        const error = new Error(event.message || "Native layout worker failed", { cause: event.error });
        error.diagnostic = { filename: event.filename, line: event.lineno, column: event.colno };
        finish(reject, error);
      };
      worker.onmessageerror = () => finish(reject, new Error("Invalid native layout worker response"));
      const { signal, onPhase, onProgress, yieldControl, ...parameters } = options;
      worker.postMessage({ input, options: parameters, reportProgress: typeof onProgress === "function" });
    } catch (error) { finish(reject, error); }
  });
}

const defaultWorkerFactory = typeof globalThis.Worker === "function"
  ? () => new Worker(new URL("./native_layout_worker.js", import.meta.url), { type: "module" })
  : null;

function createHostYield() {
  let deadline = 0;
  return () => {
    if (performance.now() < deadline) return;
    return new Promise((resolve) => setTimeout(() => {
      deadline = performance.now() + 8;
      resolve();
    }, 0));
  };
}
