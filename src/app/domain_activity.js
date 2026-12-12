// A batch import may own the foreground slot already. Keep its lifetime, but
// allow the AIG menu and the shared indicator to cancel the same operation.
export function trackDomainActivity(activity, request, options) {
  const parent = activity?.forSignal(request.signal);
  const task = parent || activity?.begin({ operation: "aig.import", title: "Opening AIG",
    phase: "reading", detail: "Reading", ...options, signal: request.signal });
  const cancel = () => { if (request.isCurrent()) request.cancel(); };
  task?.signal.addEventListener("abort", cancel, { once: true });
  if (task?.signal.aborted) cancel();
  return {
    signal: request.signal, update: task?.update, activityId: task?.activityId, read: task?.read,
    finish() {
      task?.signal.removeEventListener("abort", cancel);
      if (!parent) task?.finish();
    }
  };
}

export function aigViewActivity(operation, label) {
  const targetId = operation === "aig.style.layout" ? "aigViewStyle"
    : operation === "show-path.apply" ? "showPathButton"
      : label === "Whole" ? "wholeViewButton" : "focusedViewButton";
  return { operation, targetId, title: `Switching AIG to ${label}`, phase: "query", detail: "Preparing view" };
}
