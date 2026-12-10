import { getAdaptiveMaxScale, getZoomStep, svgViewportComponents } from "./viewport.js";

// Reframing may leave a valid camera outside the manual policy range. Steps
// towards the range remain continuous; steps away from it stop at that camera.
export function getBoundedZoomFactor(scale, factor, minimum, maximum) {
  if (![scale, factor, minimum, maximum].every(Number.isFinite) ||
      scale <= 0 || factor <= 0 || minimum <= 0 || maximum < minimum) {
    const error = new RangeError("Zoom requires finite positive scale, factor and limits");
    error.code = "viewport.zoom-invalid";
    throw error;
  }
  if (factor > 1) return scale >= maximum ? 1 : Math.min(factor, maximum / scale);
  if (factor < 1) return scale <= minimum ? 1 : Math.max(factor, minimum / scale);
  return 1;
}

export function zoomViewportAtPoint(viewport, point, factor) {
  if (factor === 1) return requireFiniteViewport(viewport);
  return requireFiniteViewport({ scale: viewport.scale * factor,
    x: point.x - (point.x - viewport.x) * factor,
    y: point.y - (point.y - viewport.y) * factor });
}

export function requireFiniteViewport(viewport) {
  if (![viewport?.x, viewport?.y, viewport?.scale].every(Number.isFinite) || viewport.scale <= 0) {
    const error = new RangeError("Viewport gesture cannot produce a non-finite camera");
    error.code = "viewport.zoom-invalid";
    throw error;
  }
  svgViewportComponents(viewport);
  return { x: viewport.x, y: viewport.y, scale: viewport.scale };
}

export function getContinuousSteppedZoom(viewport, point, steps, bounds, size) {
  const step = getZoomStep(bounds.width, size.width);
  const exponent = (steps < 0 ? 1 : -1) * Math.abs(Math.trunc(steps)) * Math.log(step);
  const factor = Math.exp(Math.max(Math.log(Number.MIN_VALUE), Math.min(Math.log(Number.MAX_VALUE), exponent)));
  return zoomViewportAtPoint(viewport, point, getBoundedZoomFactor(viewport.scale, factor, 0.25,
    getAdaptiveMaxScale(bounds.width, size.width, bounds.height, size.height)));
}
