// Netlist rendering reuses the activity attached to this signal. The AIG
// workspace already owns its relayout and links cancellation to its request.
export function beginPathRequest(activity, owner, candidate, action) {
  if (!activity || owner.ownsPathActivity) return new AbortController();
  const cross = candidate?.acrossHierarchy;
  const task = activity.begin({
    operation: cross ? "show-path.cross-hierarchy" : "show-path." + action,
    title: action === "clear" ? "Clearing Show Path" : cross ? "Tracing across modules" : "Updating Show Path",
    phase: "query", detail: "Preparing path query", targetId: "showPathButton", context: owner.diagnostic
  });
  return { signal: task.signal, abort: task.cancel, finish: task.finish, activityId: task.activityId, read: task.read, update: task.update };
}

export function createPathDistanceQuery() {
  let running;
  function cancel() {
    running?.abort();
    running = null;
  }
  async function read(owner, start) {
    cancel();
    const controller = new AbortController();
    running = controller;
    try {
      const values = owner.lookup ? await owner.lookup({ kind: "distances", id: start.id }, { signal: controller.signal })
        : owner.path.fromStart(start.id);
      if (running !== controller) throw new DOMException("Path distances superseded", "AbortError");
      return { label: start.name || start.label, values };
    } finally { if (running === controller) running = null; }
  }
  return { read, cancel };
}
