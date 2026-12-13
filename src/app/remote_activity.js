// A workbench has independent work and interrupt lanes. Only the handles
// started by a particular granted command are addressable by its request ID.
export function createRemoteActivity(activity, page) {
  const pending = new Map();

  function cancel(requestId, supersededBy) {
    let cancelled = false;
    const owner = pending.get(requestId);
    for (const handle of owner?.handles || []) {
      if (activity.cancel(handle.activityId, supersededBy)) cancelled = true;
    }
    // A replacement may arrive during endpoint lookup, before a render owns a handle.
    if (supersededBy && owner && !cancelled && !owner.signal.aborted) {
      owner.abort();
      cancelled = true;
    }
    return { requestId, cancelled };
  }

  async function execute(job, operation, details) {
    if (job.name === "activity cancel") return cancel(job.args[0], job.opts?.supersededBy);
    const controller = new AbortController();
    const { signal } = controller;
    const handles = new Set();
    let timer, rejectPending, interruptedHandle;
    const interrupted = new Promise((_, reject) => { rejectPending = reject; });
    function abort(event) {
      if (signal.aborted) return;
      interruptedHandle = [...handles].find(handle => handle.signal === event?.target);
      controller.abort();
      // Allow the operation's rejection (including partial import receipts)
      // to settle first. A missing render callback must not stall the queue.
      timer = setTimeout(() => rejectPending(signal.reason), 0);
    }
    const origin = {
      prefix: "Remote: ",
      context: { command: job.name, requestId: job.id, page },
      onBegin(handle) {
        handles.add(handle);
        handle.signal.addEventListener("abort", abort, { once: true });
      }
    };
    function runActivity(start) {
      signal.throwIfAborted();
      if (pending.get(job.id)?.runActivity !== runActivity)
        throw new DOMException("Command no longer active", "AbortError");
      return activity?.withOrigin ? activity.withOrigin(origin, start) : start();
    }
    pending.set(job.id, { handles, runActivity, abort, signal });
    try {
      const result = await Promise.race([operation({ ...job, runActivity, signal }), interrupted]);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (signal.aborted && error?.name !== "AbortError" && error?.code !== "CANCELLED") throw signal.reason;
      throw error;
    } finally {
      clearTimeout(timer);
      pending.delete(job.id);
      for (const handle of handles) handle.signal.removeEventListener("abort", abort);
      const owner = interruptedHandle || [...handles].at(-1);
      if (details && owner) Object.assign(details, { activityId: owner.activityId, phase: owner.read().phase });
    }
  }
  return {
    execute,
    resume(requestId, start) {
      const owner = pending.get(requestId);
      if (!owner) throw new DOMException("Command no longer active", "AbortError");
      return owner.runActivity(start);
    },
    dispose() {
      for (const [id, owner] of pending) {
        cancel(id);
        owner.abort();
      }
    }
  };
}
