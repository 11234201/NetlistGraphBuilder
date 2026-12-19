// File reads, pasted text and domain preparation share one import lifetime.
// Invalidating a request cancels pending work, not the last committed workspace.
export function createImportRequests(activity) {
  let current = null;
  let probe = null;
  return Object.freeze({
    // Unknown clipboard data must not cancel work until it is identified.
    // When idle, expose a cancellable foreground task during identification.
    probeClipboard() {
      probe?.cancel();
      const busy = activity?.snapshot?.().foreground;
      const task = busy ? null : activity?.begin({ operation: "import.clipboard", title: "Checking pasted JSON" });
      const controller = task || new AbortController();
      const unsubscribe = busy && activity.subscribe(({foreground}) => {
        if (foreground && foreground.activityId !== busy.activityId) controller.abort();
      });
      const handle = {
        signal: controller.signal, update: task?.update, activityId: task?.activityId,
        finish() {
          if (probe === handle) probe = null;
          unsubscribe?.();
          task?.finish();
        },
        cancel() {
          if (task) task.cancel();
          else controller.abort();
          handle.finish();
        }
      };
      probe = handle;
      return handle;
    },
    begin(options) {
      probe?.cancel();
      const previous = current;
      const task = options && activity?.begin({ phase: "reading", detail: "Reading", ...options });
      const controller = task || new AbortController();
      const request = Object.freeze({
        signal: controller.signal, update: task?.update,
        isLatest: () => current === request,
        isCurrent: () => current === request && !controller.signal.aborted,
        finish() { task?.finish(); },
        cancel() {
          if (task) task.cancel();
          else controller.abort();
        }
      });
      current = request;
      previous?.cancel();
      return request;
    }
  });
}
