import { Worker } from "node:worker_threads";
import { performance } from "node:perf_hooks";
import { createProcessLog, writeProcessLogSafely } from "../../../src/app/processLog.js";
import { restoreWorkerError, serializeWorkerError } from "../../../src/foundation/worker_error.js";

export function runCaseWorker(definition, options = {}) {
  const { timeoutMs = 20000, signal, onPhase, log = createProcessLog({ capacity: 100 }),
    operation = "aig-dot-baseline", codePrefix = "AIG_BASELINE",
    workerFactory = data => new Worker(new URL("./worker.mjs", import.meta.url), { workerData: data }) } = options;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("timeoutMs must be positive");
  const started = performance.now();
  return new Promise(resolve => {
    let worker, timer, settled = false, phase = "worker-start", phaseSequence = 0;
    const finish = async (status, result, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      if (error && status !== "cancelled") writeProcessLogSafely(entry => log.append(entry), {
        level: "error", phase: "layout", message: "AIG baseline case failed",
        details: { operation, code: error.code || `${codePrefix}_FAILED`, caseId: definition.id,
          viewStyle: definition.viewStyle, documentId: `baseline:${definition.id}`, jobId: `${definition.id}:${definition.viewStyle}`,
          workerPhase: phase, error }
      });
      try { await worker?.terminate(); } catch { /* Termination must not mask the owning failure. */ }
      let logs = "";
      try { logs = log.toJsonLines(); } catch { /* Keep the original result if the sink failed. */ }
      resolve({ id: definition.id, viewStyle: definition.viewStyle, status, ...result, wallMs: performance.now() - started,
        ...(error && { error: serializeWorkerError(error), failurePhase: phase }), logs });
    };
    const arm = nextPhase => {
      phase = nextPhase;
      clearTimeout(timer);
      timer = setTimeout(() => finish("failed", null, Object.assign(new Error(`Baseline phase '${phase}' exceeded ${timeoutMs} ms`),
        { name: "TimeoutError", code: `${codePrefix}_TIMEOUT` })), timeoutMs);
    };
    const cancel = () => finish("cancelled", null, Object.assign(new Error("AIG baseline cancelled"), { name: "AbortError" }));
    if (signal?.aborted) { void cancel(); return; }
    signal?.addEventListener("abort", cancel, { once: true });
    arm(phase);
    try {
      worker = workerFactory(definition);
      worker.on("message", message => {
        if (settled) return;
        if (message.type === "phase") {
          // A monotonically increasing phase token prevents stale progress from
          // extending the budget or reassigning a later stage's error context.
          if (message.sequence !== phaseSequence + 1) {
            void finish("failed", null, Object.assign(new Error("Invalid worker phase sequence"), { code: `${codePrefix}_PROTOCOL` })); return;
          }
          phaseSequence = message.sequence;
          arm(message.phase);
          try { onPhase?.(message.phase); } catch { /* Observation cannot alter computation. */ }
        } else if (message.type === "result") void finish("completed", message.result);
        else if (message.type === "failure") void finish("failed", null, restoreWorkerError(message.error));
      });
      worker.on("error", error => { void finish("failed", null, error); });
      worker.on("exit", code => { if (!settled) void finish("failed", null, Object.assign(new Error(`Worker exited before reporting (${code})`), { code: `${codePrefix}_WORKER_EXIT` })); });
    } catch (error) { void finish("failed", null, error); }
  });
}
