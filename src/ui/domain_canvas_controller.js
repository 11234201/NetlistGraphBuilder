import { startCanvasPan } from "./canvas_pan_controller.js";
import { createWheelGestureController } from "./wheel_gesture_controller.js";
import { cancelCanvasGestures } from "./canvas_gesture_lifecycle.js";
import { getViewportHost } from "./viewport_host.js";
import { getSteppedZoomedTransform, getFocusedObjectTransform } from "./viewport.js";

export function createDomainCanvas({ canvas, mount, readViewport, writeViewport, select, save }) {
  const getHost = () => getViewportHost(mount);
  let preview = null;
  let epoch = 0;
  let panning = false;
  let endPan = null;
  const cancelPan = () => { endPan?.({ type: "pointercancel" }); endPan = null; panning = false; };
  const read = () => preview || readViewport();
  const paint = (viewport) => {
    preview = viewport;
    getHost()?.setTransform(viewport);
  };
  const settle = () => { if (preview) writeViewport(preview); preview = null; save(); };
  const wheel = createWheelGestureController({ canvas, onSettled: settle, apply(sample) {
    if (sample.epoch !== epoch) return;
    const host = getHost();
    const box = host?.getContentBounds(), rect = host?.getViewportRect();
    const point = host?.screenToViewport(sample.clientX, sample.clientY);
    if (!box || !rect || !point) return;
    paint(getSteppedZoomedTransform(read(), point, sample.steps, box.width, rect.width, 0.05, box.height, rect.height));
  } });
  // A following gesture consumes the last queued pan frame before advancing
  // its epoch. Pointer cleanup removes the gesture class before persistence.
  const finishPreview = () => { cancelPan(); wheel.flush(); if (preview) settle(); };
  const stop = () => { epoch += 1; cancelCanvasGestures(canvas); cancelPan(); wheel.cancel(); preview = null; };
  return Object.freeze({
    viewport: () => ({ ...read() }),
    preview(viewport) { stop(); paint({ ...viewport }); },
    apply() { stop(); paint(readViewport()); preview = null; },
    stop,
    wheel(event) {
      event.preventDefault();
      if (panning) { finishPreview(); epoch += 1; }
      wheel.queue({ mode: "domain", epoch, clientX: event.clientX, clientY: event.clientY, deltaY: event.deltaY });
    },
    pointerDown(event) {
      if (event.button !== 0) return;
      finishPreview();
      epoch += 1;
      const object = event.target.closest("[data-domain-object]");
      if (object) { select(object.dataset.domainObject, false); return; }
      const gestureEpoch = epoch;
      panning = startCanvasPan({ event, target: canvas, host: getHost(), readTransform: read, commit: (value) => { if (epoch === gestureEpoch) paint(value); },
        onSession(finish) { endPan = finish; },
        onEnd({ didPan, cancelled }) { endPan = null; if (epoch !== gestureEpoch) return; panning = false; settle(); if (!didPan && !cancelled) select(null, false); } });
    },
    fit() { stop(); paint({ x: 0, y: 0, scale: 1 }); settle(); },
    focus(bounds) {
      const host = getHost();
      const viewBox = host?.getContentBounds(), rect = host?.getViewportRect();
      if (!viewBox || !rect || !bounds) return;
      stop();
      paint(getFocusedObjectTransform({ viewBox, viewportWidth: rect.width,
        viewportHeight: rect.height, bounds, targetPixels: 180 }));
      settle();
    }
  });
}
