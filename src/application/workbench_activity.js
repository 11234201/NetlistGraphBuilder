// Work is owned by a handle, never by whichever view happens to be active
// when a callback arrives. Background work can overlap across independent scopes.
export function createWorkbenchActivity({
  delayMs = 180, now = () => performance.now(), schedule = setTimeout, unschedule = clearTimeout,
  onCancelled = () => {}
} = {}) {
  const active = new Map();
  const subscribers = new Set();
  const bySignal = new WeakMap();
  let nextId = 0;
  let disposed = false;
  let origin;

  // Capture only work started by this call. Async continuations must re-enter
  // explicitly so a user action during an await never inherits command ownership.
  function withOrigin(source, operation) {
    const previous = origin;
    origin = source;
    try { return operation(); }
    finally { origin = previous; }
  }

  function snapshot() {
    const channels = { foreground: null, background: null, export: null };
    for (const { value } of active.values()) {
      // A status-only analysis must not hide an ongoing data transfer.
      if (value.channel === "background" && channels.background?.visible &&
          channels.background.showWhenIdle && !value.showWhenIdle) continue;
      if (!channels[value.channel]?.visible || value.visible) channels[value.channel] = value;
    }
    return Object.freeze(channels);
  }
  function notify() {
    // Work started by subscribers has its own owner, even when notification
    // happens inside the synchronous part of a remote command.
    withOrigin(null, () => {
      for (const listener of subscribers) safely(() => listener(snapshot()));
    });
  }
  function end(entry, reason, supersededBy) {
    if (!active.delete(entry.value.activityId)) return false;
    if (entry.timer != null) unschedule(entry.timer);
    entry.parent?.removeEventListener("abort", entry.abort);
    bySignal.delete(entry.controller.signal);
    if (reason) {
      const { operation, activityId, phase, startedAt } = entry.value;
      entry.controller.abort(reason);
      safely(() => onCancelled({ ...entry.context, operation, activityId, phase, supersededBy,
        code: operation + "." + reason, elapsedMs: Math.round(now() - startedAt),
        recovery: "retained-previous-view" }));
    }
    notify();
    return true;
  }
  function update(activityId, progress, context) {
    const entry = active.get(activityId);
    if (!entry || !progress) return false;
    if (context) Object.assign(entry.context, { jobId: context.jobId, sessionId: context.sessionId,
      documentId: context.documentId, documentRevision: context.sourceRevision });
    const previous = entry.value;
    const { phase = previous.phase, detail = phase, completed, total, side } = progress;
    const counted = Number.isFinite(completed) && Number.isFinite(total) && total > 0;
    const step = Object.freeze({ phase, detail, ...(counted && { completed, total }) });
    const sides = side === "left" || side === "right" ? Object.freeze({ ...previous.sides, [side]: step }) : null;
    const summary = sides ? ["left", "right"].filter(key => sides[key])
      .map(key => (key === "left" ? "A: " : "B: ") + sides[key].detail).join(" · ") : detail;
    entry.value = Object.freeze({ ...previous, phase, detail: summary, sides,
      completed: step.completed, total: step.total, indeterminate: !counted || Boolean(sides) });
    notify();
    return true;
  }
  function begin({ channel = "foreground", operation, title, targetId, signal, context,
    phase = "preparing", detail = "Preparing", cancellable = true, showWhenIdle = false } = {}) {
    if (disposed || !["foreground", "background", "export"].includes(channel)) throw new Error("Invalid activity scope");
    const activityId = "act:" + ++nextId;
    const controller = new AbortController();
    const source = channel === "background" ? null : origin;
    if (source?.prefix && !title?.startsWith(source.prefix)) title = source.prefix + (title || operation);
    const entry = { controller, parent: signal, context: { ...context, ...source?.context },
      value: Object.freeze({ activityId, channel, operation, title, targetId, phase, detail, cancellable,
        ...(channel === "background" && showWhenIdle && { showWhenIdle: true }),
        startedAt: now(), visible: delayMs <= 0, indeterminate: true, sides: null }) };
    const handle = Object.freeze({
      activityId, signal: controller.signal, isCurrent: () => active.has(activityId),
      update: (progress, context) => update(activityId, progress, context),
      read: () => entry.value,
      cancel: () => end(entry, "cancelled"), finish: () => end(entry)
    });
    if (signal?.aborted) { controller.abort(signal.reason); return handle; }
    const previous = channel === "background" ? null : [...active.values()].find(item => item.value.channel === channel);
    active.set(activityId, entry);
    bySignal.set(controller.signal, handle);
    entry.abort = () => end(entry, signal.reason === "superseded" ? "superseded" : "cancelled");
    signal?.addEventListener("abort", entry.abort, { once: true });
    if (!entry.value.visible) entry.timer = schedule(() => {
      if (!handle.isCurrent()) return;
      entry.value = Object.freeze({ ...entry.value, visible: true });
      notify();
    }, delayMs);
    if (source?.onBegin) safely(() => source.onBegin(handle));
    if (previous) end(previous, "superseded", activityId);
    else notify();
    return handle;
  }
  function cancel(activityId, supersededBy) {
    const entry = active.get(activityId);
    return entry?.value.cancellable ? end(entry, supersededBy ? "superseded" : "cancelled", supersededBy) : false;
  }
  return Object.freeze({
    begin, update, snapshot, cancel, withOrigin, forSignal: signal => bySignal.get(signal),
    cancelChannel(channel = "foreground") {
      let cancelled = false;
      for (const { value } of [...active.values()]) {
        if (value.channel === channel && cancel(value.activityId)) cancelled = true;
      }
      return cancelled;
    },
    subscribe(listener) {
      if (!disposed) subscribers.add(listener);
      safely(() => listener(snapshot()));
      return () => subscribers.delete(listener);
    },
    dispose() {
      disposed = true;
      for (const entry of [...active.values()]) end(entry, "cancelled");
      subscribers.clear();
    }
  });
}

function safely(callback) {
  try {
    const pending = callback();
    if (pending?.then) Promise.resolve(pending).catch(() => {});
  } catch { /* Observers must not change the job outcome. */ }
}
