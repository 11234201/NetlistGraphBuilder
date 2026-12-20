// File reads, pasted text and domain preparation share one import lifetime.
// Invalidating a request cancels pending work, not the last committed workspace.
export function createImportRequests(activity) {
  let current = null;
  let probe = null;
  return Object.freeze({
    // Unknown clipboard data must not cancel work until it is identified.
    // Keep the original Worker signal when an overlapping task frees the foreground.
    probeClipboard() {
      probe?.cancel();
      const busy = activity?.snapshot?.().foreground;
      const controller = new AbortController();
      let task, unsubscribe;
      function promote() {
        unsubscribe?.();
        task = activity?.begin({ operation: "import.clipboard", title: "Checking pasted JSON" });
        if (!task) return;
        const abort = () => controller.abort(task.signal.reason);
        if (task.signal.aborted) abort();
        else task.signal.addEventListener("abort", abort, { once: true });
      }
      const handle = {
        signal: controller.signal, update: progress => task?.update(progress),
        get activityId() { return task?.activityId; },
        isCurrent: () => probe === handle && !controller.signal.aborted,
        finish() {
          if (probe === handle) probe = null;
          unsubscribe?.();
          task?.finish();
        },
        cancel() {
          task?.cancel();
          controller.abort();
          handle.finish();
        }
      };
      probe = handle;
      if (!busy) promote();
      else unsubscribe = activity.subscribe(({ foreground }) => {
        if (!foreground) promote();
        else if (foreground.activityId !== busy.activityId) handle.cancel();
      });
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
