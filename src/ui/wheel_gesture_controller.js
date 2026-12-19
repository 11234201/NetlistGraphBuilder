import { createLatestFrameScheduler } from "./frameScheduler.js";
import { hasCanvasViewport, hasCompositedViewport, hasOnlyCanvasViewports, setViewportGesturePreview } from "./viewport_host.js";
import { finishCanvasPan } from "./canvas_pan_controller.js";
import { registerCanvasGesture } from "./canvas_gesture_lifecycle.js";

const CANVAS_QUIET_INTERVAL_MS = 96;
const CANVAS_PREVIEW_IDLE_MS = 24;

export function createWheelGestureController({ canvas, apply, onSettled, settleDelay = 140, schedulerFactory = createLatestFrameScheduler, timers = globalThis }) {
  if (!canvas || typeof apply !== "function") throw new Error("Wheel gesture controller requires canvas and apply port");
  let pending = null;
  let settleTimer = null;
  let previewTimer = null;
  let generation = 0;
  let interacting = false;
  let applied = false;
  let releaseGesture = null;
  function settle(token) {
    if (token !== generation || pending) return;
    cancelPreviewTimer();
    frames.flush();
    releaseOwnership();
    onSettled?.();
  }
  // A compositor stall can let an idle timer fire while the browser still has
  // wheel events awaiting presentation. Allow queued input to supersede this
  // settlement across the next paint before committing history and persistence.
  const confirmPaint = schedulerFactory(({ token, presented }) => {
    if (token !== generation) return;
    if (presented) settle(token);
    else confirmPaint.schedule({ token, presented: true });
  });
  // Start the quiet interval after the last zoom frame has been presented. A
  // slow SVG frame must not spend the interval and restore details while the
  // next wheel input is already waiting to be dispatched.
  const afterPaint = schedulerFactory((token) => {
    if (token !== generation || pending) return;
    const quietInterval = hasCanvasViewport(canvas) ? Math.min(settleDelay, CANVAS_QUIET_INTERVAL_MS) : settleDelay;
    settleTimer = timers.setTimeout(() => {
      if (token !== generation) return;
      settleTimer = null;
      if (hasCompositedViewport(canvas)) confirmPaint.schedule({ token, presented: false });
      else settle(token);
    }, quietInterval);
    // Refresh a retained bitmap promptly, keeping wheel ownership, history
    // and persistence on the longer debounce. SVG detail is expensive to
    // restore, so a mixed Compare keeps its single shared settlement.
    if (quietInterval > CANVAS_PREVIEW_IDLE_MS && hasOnlyCanvasViewports(canvas)) {
      previewTimer = timers.setTimeout(() => {
        if (token !== generation || pending) return;
        previewTimer = null;
        setInteracting(false);
      }, CANVAS_PREVIEW_IDLE_MS);
    }
  });
  const frames = schedulerFactory((sample) => {
    if (pending === sample) pending = null;
    const token = generation;
    try { apply(sample); }
    catch (error) { cancel(); throw error; }
    if (token !== generation) return;
    applied = true;
    afterPaint.schedule(token);
  });

  function setInteracting(value) {
    if (interacting === value) return;
    interacting = value;
    try { setViewportGesturePreview(canvas, "wheel", value); }
    finally { canvas.classList[value ? "add" : "remove"]("is-view-interacting"); }
  }

  function cancelPreviewTimer() {
    timers.clearTimeout(previewTimer);
    previewTimer = null;
  }

  function cancelSettlement() {
    generation += 1;
    cancelPreviewTimer();
    timers.clearTimeout(settleTimer);
    settleTimer = null;
    afterPaint.cancel();
    confirmPaint.cancel();
  }

  function queue(sample) {
    cancelSettlement();
    releaseGesture ||= registerCanvasGesture(canvas, cancel, { onBlur });
    // The pan flushes its last frame before releasing its preview. Acquire
    // both Compare panes first so neither starts restoring that old frame.
    const token = generation;
    try {
      setInteracting(true);
      if (finishCanvasPan(canvas) && token === generation) applied = true;
    } catch (error) {
      cancel();
      throw error;
    }
    if (token !== generation) return;
    const sameTarget = pending && pending.mode === sample.mode && pending.side === sample.side;
    if (sameTarget) {
      pending.clientX = sample.clientX;
      pending.clientY = sample.clientY;
      pending.steps += sample.deltaY < 0 ? -1 : 1;
    } else {
      frames.flush();
      if (token !== generation) return;
      pending = { ...sample, steps: sample.deltaY < 0 ? -1 : 1 };
    }
    frames.schedule(pending);
  }

  function releaseOwnership() {
    try { setInteracting(false); }
    finally {
      releaseGesture?.();
      releaseGesture = null;
      applied = false;
    }
  }

  function onBlur() {
    const commit = applied;
    cancel();
    if (commit) onSettled?.();
  }

  function cancel() {
    cancelSettlement();
    frames.cancel();
    pending = null;
    releaseOwnership();
  }

  return Object.freeze({
    queue,
    cancel,
    flush() {
      cancelSettlement();
      frames.flush();
      afterPaint.cancel();
      releaseOwnership();
    }
  });
}
