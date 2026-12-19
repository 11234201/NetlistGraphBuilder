import { createLatestFrameScheduler } from "./frameScheduler.js";
import { hasPointerDragged } from "./pointerGesture.js";
import { startPointerSession } from "./pointerSession.js";
import { createSvgViewportHost } from "./svg_viewport_host.js";
import { setViewportGesturePreview } from "./viewport_host.js";
import { getPannedTransform } from "./viewport.js";
import { registerCanvasGesture } from "./canvas_gesture_lifecycle.js";

const activePans = new WeakMap();

export function finishCanvasPan(target) {
  const pan = activePans.get(target);
  if (!pan) return false;
  pan.finish({ type: "pointercancel" });
  return pan.applied;
}

export function startCanvasPan({ event, target, host, svg, transform, readTransform, commit, onEnd, onSession }) {
  if (!event || !target || (!host && !svg) || typeof commit !== "function") return false;
  const viewportHost = host || createSvgViewportHost(svg?.parentElement, { readSvg: () => svg });
  const getIdentity = () => viewportHost.getMountIdentity?.() || viewportHost.getPresentationElement?.();
  const identity = getIdentity();
  if (!viewportHost.getContentBounds()) return false;
  finishCanvasPan(target);
  // Finishing an earlier pan can commit its last queued frame. Read the new
  // origin afterwards, including when Compare uses independent viewports.
  const start = { ...clientPoint(event), transform: { ...(readTransform ? readTransform() : transform) } };
  let releaseGesture;
  let didPan = false;
  const pan = { applied: false };
  const frames = createLatestFrameScheduler((point) => {
    if (getIdentity() !== identity) return;
    const bounds = viewportHost.getContentBounds(), rect = viewportHost.getViewportRect();
    if (!bounds || !rect) return;
    commit(getPannedTransform(
      start.transform,
      start,
      point,
      bounds,
      rect
    ));
    pan.applied = true;
  });
  const finish = startPointerSession({
    target,
    pointerId: event.pointerId,
    onMove(moveEvent) {
      const point = clientPoint(moveEvent);
      if (!didPan) {
        if (!hasPointerDragged(start, point)) return;
        didPan = true;
        target.classList.add("is-panning");
        setViewportGesturePreview(target, "pan", true);
      }
      frames.schedule(point);
    },
    beforeEnd() {
      try { frames.flush(); }
      finally {
        if (activePans.get(target) === pan) activePans.delete(target);
        releaseGesture?.();
        if (didPan) {
          try { setViewportGesturePreview(target, "pan", false); }
          finally { target.classList.remove("is-panning"); }
        }
      }
    },
    onEnd(endEvent) {
      onEnd?.({ didPan, cancelled: endEvent?.type === "pointercancel" || getIdentity() !== identity });
    }
  });
  pan.finish = finish;
  activePans.set(target, pan);
  releaseGesture = registerCanvasGesture(target, () => {
    frames.cancel();
    finish({ type: "pointercancel" });
  }, {
    onBlur() {
      // A lost window can suspend animation frames. Keep only the movement
      // that was already displayed, without treating a stationary press as a click.
      frames.cancel();
      finish({ type: pan.applied ? "blur" : "pointercancel" });
    }
  });
  onSession?.(finish);
  return true;
}

function clientPoint(event) {
  const x = Number(event?.clientX);
  const y = Number(event?.clientY);
  return { x: Number.isFinite(x) ? x : 0, y: Number.isFinite(y) ? y : 0 };
}
