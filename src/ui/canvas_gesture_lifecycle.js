// UI gesture resources belong to the canvas, even when different workspaces
// temporarily use that same element. Replacement discards queued input;
// ordinary gesture takeover can still flush its final frame explicitly.
const activeGestures = new WeakMap();

// A retained Canvas preview may already be sharp while a wheel transaction
// still owns the viewport. An older queued save must wait for that owner.
export function canPersistCanvasView(canvas) {
  return !activeGestures.has(canvas) && !canvas?.matches?.(".is-panning,.is-node-dragging,.is-view-interacting");
}

export function registerCanvasGesture(canvas, cancel, { onBlur } = {}) {
  let gestures = activeGestures.get(canvas);
  if (!gestures) activeGestures.set(canvas, gestures = new Set());
  gestures.add(cancel);
  const view = canvas.ownerDocument?.defaultView;
  if (onBlur) view?.addEventListener?.("blur", onBlur);
  return () => {
    if (onBlur) view?.removeEventListener?.("blur", onBlur);
    gestures.delete(cancel);
    if (!gestures.size && activeGestures.get(canvas) === gestures) activeGestures.delete(canvas);
  };
}

export function cancelCanvasGestures(element) {
  const canvas = element?.closest?.(".canvas") || element;
  const gestures = activeGestures.get(canvas);
  if (!gestures) return;
  activeGestures.delete(canvas);
  const errors = [];
  for (const cancel of [...gestures]) {
    try { cancel(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "Canvas gesture cancellation failed");
}
