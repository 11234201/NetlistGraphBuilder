// File reads, pasted text and domain preparation share one import lifetime.
// Invalidating a request cancels pending work, not the last committed workspace.
export function createImportRequests(activity) {
  let current = null;
  return Object.freeze({
    begin(options) {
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
