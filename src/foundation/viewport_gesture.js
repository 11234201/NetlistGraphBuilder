import { createViewportProjection, getAdaptiveMaxScale } from "./viewport.js";
import { getBoundedZoomFactor, requireFiniteViewport, zoomViewportAtPoint } from "./viewport_zoom.js";

// Pan shares a CSS-pixel delta. Zoom shares a factor and normalized container
// anchor; neither operation copies another pane's world-coordinate camera.
export function synchronizeViewportGesture({ previous, next, sourceBounds, sourceSize,
  targetViewport, targetBounds, targetSize, normalizedAnchor }) {
  const source = createViewportProjection(sourceSize, sourceBounds);
  const destination = createViewportProjection(targetSize, targetBounds);
  requireFiniteViewport(previous); requireFiniteViewport(next); requireFiniteViewport(targetViewport);
  const proposed = next.scale / previous.scale;
  if (proposed === 1) return { source: next, target: requireFiniteViewport({ ...targetViewport,
    x: targetViewport.x + (next.x - previous.x) * source.fitScale / destination.fitScale,
    y: targetViewport.y + (next.y - previous.y) * source.fitScale / destination.fitScale }) };
  const factorFor = (viewport, bounds, size) => getBoundedZoomFactor(viewport.scale, proposed, 0.25,
    getAdaptiveMaxScale(bounds.width, size.width, bounds.height, size.height));
  const factors = [factorFor(previous, sourceBounds, sourceSize), factorFor(targetViewport, targetBounds, targetSize)];
  const factor = proposed > 1 ? Math.min(...factors) : Math.max(...factors);
  const anchor = normalizedAnchor
    ? source.screenToViewport((sourceSize.left || 0) + normalizedAnchor.x * sourceSize.width,
      (sourceSize.top || 0) + normalizedAnchor.y * sourceSize.height)
    : { x: (next.x - previous.x * proposed) / (1 - proposed), y: (next.y - previous.y * proposed) / (1 - proposed) };
  const normalized = normalizedAnchor || { x: (source.x + anchor.x * source.fitScale) / sourceSize.width,
    y: (source.y + anchor.y * source.fitScale) / sourceSize.height };
  const targetAnchor = destination.screenToViewport(
    (targetSize.left || 0) + normalized.x * targetSize.width, (targetSize.top || 0) + normalized.y * targetSize.height);
  return { source: zoomViewportAtPoint(previous, anchor, factor),
    target: zoomViewportAtPoint(targetViewport, targetAnchor, factor) };
}
