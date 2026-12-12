import { adoptWorkerSnapshot } from "./immutable_snapshot.js";
import { requestWorker, workerAbortError } from "./worker_request.js";

// Keep synchronous CLI callers synchronous. Only a structured clone owned by
// this request may be adopted in place. Inline results can share input data.
export function runWorkerTask(request, { workerFactory, signal, onProgress, runInline,
  adopt = adoptWorkerSnapshot, finish = value => value }) {
  function check() {
    if (signal?.aborted) throw workerAbortError();
  }
  function accept(value) {
    check();
    return finish(value);
  }
  async function runIsolated() {
    check();
    const result = await requestWorker(workerFactory(), request, { signal, onProgress });
    check();
    return accept(await adopt(result, { signal }));
  }
  if (workerFactory) return runIsolated();
  check();
  return accept(runInline(request, progress => {
    try { Promise.resolve(onProgress?.(progress)).catch(() => {}); } catch { /* Observer only. */ }
    check();
  }));
}
