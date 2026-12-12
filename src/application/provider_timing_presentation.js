const cancelled = error => error?.name === "AbortError" || error?.code === "CANCELLED";

// Scheduling belongs here; domain projection and transactional host/state ports
// are shared by Single and Compare. A failed operation retains its original error.
export function createProviderTimingPresentation({ read, isCurrent, project, execute, begin, cancelSession,
  prepare, commitState, commitDataOnly, afterCommit, reportFailure, asynchronous = false }) {
  const policy = Object.freeze({ id: "provider-timing-presentation", executionMode: asynchronous ? "async" : "sync" });
  const pending = new Map();
  let disposed = false;
  function report(error, capture, details) {
    try { reportFailure(error, capture, details); } catch { /* Preserve the operation failure. */ }
  }
  return Object.freeze({
    async apply(dataset, scope = {}) {
      if (disposed) return { status: "cancelled" };
      const key = scope.side === "A" ? "left" : scope.side === "B" ? "right" : scope.side || "single";
      pending.get(key)?.abort();
      const controller = new AbortController(); pending.set(key, controller);
      const abort = () => controller.abort();
      scope.signal?.addEventListener("abort", abort, { once: true });
      if (scope.signal?.aborted) abort();
      let capture;
      const current = () => !disposed && pending.get(key) === controller && !controller.signal.aborted &&
        (scope.isCurrent?.() ?? true) && (!capture || isCurrent(capture));
      try {
        if (!current()) return { status: "cancelled" };
        capture = read(scope);
        if (!capture || !current()) return { status: "cancelled" };
        // Invalidation is immediate source-independent data state. A subsequent
        // view command must see empty effective timing even if it supersedes the
        // pending presentation; the immutable original remains in sourceTiming.
        const invalidating = dataset?.allowCriticalHighlight === false;
        if (invalidating) commitDataOnly(capture, dataset);
        if (!capture.displayed) {
          if (!invalidating) commitDataOnly(capture, dataset);
          return { status: "committed" };
        }
        cancelSession(capture.sessionId);
        return await new Promise(resolve => {
          let settled = false;
          const settle = result => {
            if (settled) return;
            settled = true; controller.signal.removeEventListener("abort", stopped); resolve(result);
          };
          const stopped = () => settle({ status: "cancelled" });
          const fail = (error, stage) => {
            if (settled) return;
            let active = !controller.signal.aborted;
            try { active = current(); } catch { /* Retain the original port exception. */ }
            if (!active || cancelled(error)) { settle({ status: "cancelled" }); return; }
            report(error, capture, { stage });
            settle({ status: "failed", error, reported: true });
          };
          controller.signal.addEventListener("abort", stopped, { once: true });
          try {
            const completion = execute({ provider: policy, signal: controller.signal, onProgress: scope.onProgress,
              tasks: [{ kind: "provider-timing", beginComputation: () => begin(capture),
                run: context => project(capture, dataset, context?.signal || controller.signal, context?.reportProgress || scope.onProgress) }],
              preparePresentation: ([result]) => prepare(capture, result.artifact.value, current, controller.signal,
                () => commitState(capture, result.artifact.value, dataset), scope.onProgress),
              onCommit() {
                try {
                  if (!current()) { settle({ status: "cancelled" }); return; }
                  afterCommit(capture);
                  settle({ status: "committed" });
                } catch (error) {
                  let active = !controller.signal.aborted;
                  try { active = current(); } catch { /* Retain the original refresh exception. */ }
                  if (!active || cancelled(error)) { settle({ status: "cancelled" }); return; }
                  report(error, capture, { committed: true, stage: "refresh" });
                  settle({ status: "committed", partial: true, error, reported: true });
                }
              },
              onError: fail,
              onSettled(results) {
                if (!settled && results.some(result => result.status !== "committed")) settle({ status: "cancelled" });
              }
            });
            Promise.resolve(completion).catch(error => fail(error, "execution"));
          } catch (error) { fail(error, "execution"); }
        });
      } catch (error) {
        let active = !controller.signal.aborted;
        try { active = current(); } catch { /* Retain the original capture/presentation exception. */ }
        if (!active || cancelled(error)) return { status: "cancelled" };
        report(error, capture || scope, { stage: capture ? "presentation" : "capture" });
        return { status: "failed", error, reported: true };
      } finally {
        scope.signal?.removeEventListener("abort", abort);
        if (pending.get(key) === controller) pending.delete(key);
      }
    },
    dispose() { disposed = true; for (const controller of pending.values()) controller.abort(); pending.clear(); }
  });
}
