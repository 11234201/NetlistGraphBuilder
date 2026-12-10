import { getReframedViewportTransform } from "../foundation/viewport.js";
import { createViewportFrame, normalizeViewportFrame } from "../foundation/viewport_frame.js";

// Compute before installing any candidate DOM. A missing archive reference uses
// its old zero-origin extent; null explicitly means the current Scene frame.
export function prepareWorkspaceViewport(data, workspace, rect) {
  if (!(rect?.width > 0 && rect?.height > 0) || !workspace.scene?.bounds) return null;
  const viewportFrame = createViewportFrame(workspace.scene.bounds, rect);
  const viewport = data.transform;
  const validateCamera = () => getReframedViewportTransform({ transform: viewport,
    previousViewBox: viewportFrame.viewBox, nextViewBox: viewportFrame.viewBox,
    previousViewport: viewportFrame.viewportSize, nextViewport: viewportFrame.viewportSize });
  if (data.viewportFrame === null) { validateCamera(); return { viewport, viewportFrame }; }
  const previous = data.viewportFrame === undefined
    ? createViewportFrame({ x: 0, y: 0, width: Math.max(640, Number(workspace.graph?.legacyViewportBounds?.width ?? workspace.graph?.width) || 0),
      height: Math.max(420, Number(workspace.graph?.legacyViewportBounds?.height ?? workspace.graph?.height) || 0) }, rect)
    : normalizeViewportFrame(data.viewportFrame);
  if (sameFrame(previous, viewportFrame)) { validateCamera(); return { viewport, viewportFrame }; }
  return {
    viewport: getReframedViewportTransform({ transform: viewport,
      previousViewBox: previous.viewBox, nextViewBox: viewportFrame.viewBox,
      previousViewport: previous.viewportSize, nextViewport: viewportFrame.viewportSize }),
    viewportFrame
  };
}

function sameFrame(a, b) {
  return ["x", "y", "width", "height"].every(key => a.viewBox[key] === b.viewBox[key]) &&
    ["width", "height"].every(key => a.viewportSize[key] === b.viewportSize[key]);
}
