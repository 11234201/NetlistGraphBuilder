import { getReframedViewportTransform } from "../foundation/viewport.js";
import { createViewportFrame, normalizeViewportFrame } from "../foundation/viewport_frame.js";

// Compute before installing any candidate DOM. A missing archive reference uses
// its old zero-origin extent; null explicitly means the current Scene frame.
export function prepareWorkspaceViewport(data, workspace, rect) {
  if (!(rect?.width > 0 && rect?.height > 0) || !workspace.scene?.bounds) return null;
  const viewportFrame = createViewportFrame(workspace.scene.bounds, rect);
  const validateCamera = viewport => getReframedViewportTransform({ transform: viewport,
    previousViewBox: viewportFrame.viewBox, nextViewBox: viewportFrame.viewBox,
    previousViewport: viewportFrame.viewportSize, nextViewport: viewportFrame.viewportSize });
  let viewport = data.transform;
  if (data.viewportFrame === undefined && workspace.graph?.legacyViewportTranslation !== undefined) {
    validateCamera(viewport);
    viewport = legacyViewportTransform(viewport, workspace.graph.legacyViewportTranslation);
  }
  if (data.viewportFrame === null) { validateCamera(viewport); return { viewport, viewportFrame }; }
  // Both retired Hosts rounded the zero-origin extent up before applying the
  // saved raw camera. Current signed frames retain their fractional bounds.
  const previous = data.viewportFrame === undefined
    ? createViewportFrame({ x: 0, y: 0, width: Math.max(640, Math.ceil(Number(workspace.graph?.legacyViewportBounds?.width ?? workspace.graph?.width) || 0)),
      height: Math.max(420, Math.ceil(Number(workspace.graph?.legacyViewportBounds?.height ?? workspace.graph?.height) || 0)) }, rect)
    : normalizeViewportFrame(data.viewportFrame);
  if (sameFrame(previous, viewportFrame)) { validateCamera(viewport); return { viewport, viewportFrame }; }
  return {
    viewport: getReframedViewportTransform({ transform: viewport,
      previousViewBox: previous.viewBox, nextViewBox: viewportFrame.viewBox,
      previousViewport: previous.viewportSize, nextViewport: viewportFrame.viewportSize }),
    viewportFrame
  };
}

// Old positioned routing displayed world geometry after a whole-graph rebase.
// Reproduce that camera reference numerically; never translate the new graph.
function legacyViewportTransform(viewport, translation) {
  if (translation === undefined) return viewport;
  if (!translation || ![translation.x, translation.y].every(Number.isFinite)) {
    throw Object.assign(new RangeError("Legacy camera translation requires finite coordinates"), {
      code: "viewport.frame-invalid", diagnostic: { field: "legacyViewportTranslation", reason: "invalid-translation" } });
  }
  return { x: viewport.x + translation.x * viewport.scale,
    y: viewport.y + translation.y * viewport.scale, scale: viewport.scale };
}

function sameFrame(a, b) {
  return ["x", "y", "width", "height"].every(key => a.viewBox[key] === b.viewBox[key]) &&
    ["width", "height"].every(key => a.viewportSize[key] === b.viewportSize[key]);
}
