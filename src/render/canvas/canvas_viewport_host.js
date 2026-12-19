import { createViewportProjection } from "../../foundation/viewport.js";
import { getSceneSpatialIndex } from "../scene_spatial_index.js";
import { CELL_MAPPING_CHANGES } from "../../contracts/provider_snapshot.js";
import { createCanvasDragOverlay } from "./canvas_drag_overlay.js";
import { clearCanvas, createCanvasRenderer } from "./canvas_renderer.js";
import { createCanvasScenePainter, getCanvasDetailLevel } from "./canvas_scene_painter.js";
import { createCanvasSelectionOverlay } from "./canvas_selection_overlay.js";
import { createCanvasThemeTokens } from "./canvas_theme_tokens.js";

const MAX_CANVAS_SIDE = 16384;
const MAX_REALTIME_ITEMS = 1500;
const MIN_HIT_SCALE = 0.25;
const HIT_SCREEN_PIXELS = 6;
const INITIAL_TRANSFORM = Object.freeze({ x: 0, y: 0, scale: 1 });
const LAYER_STYLE = Object.freeze({ display: "block", position: "absolute", inset: "0", width: "100%", height: "100%",
  pointerEvents: "none", transformOrigin: "0 0" });

export function createCanvasViewportHost({ mountElement, viewportElement = mountElement, displayScene,
  initialTransform = INITIAL_TRANSFORM, readViewportRect = () => viewportElement.getBoundingClientRect(),
  isCurrent = () => true, onContextLost, onError, onWarning, onPaintComplete, onPaintCancelled, onProgress }) {
  const document = mountElement.ownerDocument;
  const window = document.defaultView;
  const requestFrame = window.requestAnimationFrame.bind(window);
  const cancelFrame = window.cancelAnimationFrame.bind(window);
  const bounds = displayScene.bounds;
  const canvases = ["base", "overlay", "gesture"].map(name => createLayer(document, name));
  const [base, overlay, gesture] = canvases;
  const buffer = document.createElement("canvas");
  const allCanvases = [...canvases, buffer];
  const [baseContext, overlayContext, gestureContext, bufferContext] = allCanvases.map(getContext);
  const a11y = createAccessibilityProxy(document, displayScene.ariaLabel);
  const theme = createCanvasThemeTokens(viewportElement);
  let painterWarningCount = 0;
  const painter = createCanvasScenePainter(theme, { Path: window.Path2D, onWarning(error, details) {
    if (paintIsCurrent() && painterWarningCount++ < 10) onWarning?.(error, details);
  } });
  const selection = createCanvasSelectionOverlay(displayScene, painter, overlayContext);
  const drag = createCanvasDragOverlay({ scene: displayScene, painter, baseContext, context: gestureContext, theme });
  let transform = normalizeTransform(initialTransform);
  let compare = null;
  let disposed = false;
  let failed = false;
  let paintedView = null;
  let detail = "overview";
  let visibleNodeCount = 0;
  let visibleCount = 0;
  let painting = false;
  let restoring = false;
  let overlayFrame = null;
  let dragFrame = null;
  let previewTransform = "";
  let previewSampling = "";
  let resolution = null;
  const gestures = new Set();
  const renderer = createCanvasRenderer({ scene: displayScene, painter, context: bufferContext,
    postTask: window.scheduler?.postTask?.bind(window.scheduler),
    requestFrame, cancelFrame, now: window.performance.now.bind(window.performance), onPaint: finishPaint, onError: paintFailed });

  Object.assign(mountElement.style, { position: "relative", width: "100%", height: "100%", overflow: "hidden" });
  mountElement.classList.add("schematic-canvas-viewport");
  mountElement.append(...canvases, a11y);
  for (const canvas of allCanvases) canvas.addEventListener("contextlost", contextLost);
  const observer = typeof window.ResizeObserver === "function" ? new window.ResizeObserver(resize) : null;
  observer?.observe(viewportElement);
  watchDpr();
  paint();

  function getViewportRect() { return disposed ? null : readViewportRect(); }
  function plot() { return createViewportProjection(getViewportRect(), bounds, transform); }
  function paintIsCurrent() { return !disposed && !failed && (paintedView !== null || isCurrent()); }

  function setTransform(value) {
    if (disposed || failed || matchesTransform(value)) return;
    transform = normalizeTransform(value);
    if (gestures.size && paintedView && visibleCount >= MAX_REALTIME_ITEMS) {
      moveRetainedLayers(createViewportProjection(paintedView.rect, bounds, transform));
    } else paint();
  }

  function matchesTransform(value) {
    return value?.x === transform.x && value?.y === transform.y && value?.scale === transform.scale;
  }

  function setGesturePreview(kind, active) {
    if (disposed || failed || (kind !== "pan" && kind !== "wheel")) return;
    if (active) {
      gestures.add(kind);
      if (restoring) {
        renderer.cancel();
        painting = restoring = false;
      }
    } else if (gestures.delete(kind) && !gestures.size) restorePreview();
  }

  function restorePreview() {
    if (!previewTransform || painting) return;
    const rect = getViewportRect();
    if (!sameSize(rect)) return paint();
    if (matchesTransform(paintedView.camera)) resetPreview();
    else paint(true);
  }

  function resetPreview() {
    if (!previewTransform) return;
    previewTransform = "";
    previewSampling = "";
    for (const canvas of canvases) {
      if (canvas.style.display === "none") continue;
      canvas.style.transform = "";
      canvas.style.imageRendering = "";
      canvas.style.willChange = "";
    }
  }

  function showLayer(canvas, visible) {
    const display = visible ? "block" : "none";
    if (canvas.style.display === display) return;
    canvas.style.transform = visible ? previewTransform : "";
    canvas.style.imageRendering = visible ? previewSampling : "";
    canvas.style.willChange = visible && previewTransform ? "transform" : "";
    canvas.style.display = display;
  }

  function moveRetainedLayers(projection) {
    const previous = paintedView.projection;
    const scale = projection.scale / previous.scale;
    const x = projection.x - previous.x * scale;
    const y = projection.y - previous.y * scale;
    const css = `translate(${x}px, ${y}px) scale(${scale})`;
    // Nearest-neighbour sampling is transient. Preserve normal filtering for
    // text, pure translations and the complete bitmap after recovery.
    const sampling = detail === "overview" && scale !== 1 ? "pixelated" : "";
    for (const canvas of canvases) {
      if (canvas.style.display === "none") continue;
      if (!previewTransform) canvas.style.willChange = "transform";
      if (sampling !== previewSampling) canvas.style.imageRendering = sampling;
      canvas.style.transform = css;
    }
    previewSampling = sampling;
    previewTransform = css;
  }

  function paint(recovery = false) {
    if (!paintIsCurrent()) {
      if (!paintedView && !disposed && !failed) onPaintCancelled?.();
      return;
    }
    const rect = getViewportRect();
    const width = Math.max(0, rect.width), height = Math.max(0, rect.height);
    const dpr = deviceScale(window.devicePixelRatio, width, height);
    resizeCanvas(buffer, width, height, dpr);
    painting = true;
    restoring = recovery;
    renderer.paint({ width, height, dpr, rect, recovery, camera: transform, projection: createViewportProjection(rect, bounds, transform), compare,
      isCurrent: paintIsCurrent, initial: !paintedView, onPaintCancelled, onProgress: paintedView ? null : onProgress });
  }

  function finishPaint(view, nodes, wires, nextDetail) {
    if (!paintIsCurrent()) return;
    const initial = paintedView === null;
    if (initial) {
      // Prepare hit geometry before the mount accepts pointer input.
      getSceneSpatialIndex(displayScene);
    }
    paintedView = view;
    painting = restoring = false;
    detail = nextDetail;
    visibleNodeCount = nodes;
    visibleCount = nodes + wires;
    for (const canvas of canvases) resizeCanvas(canvas, view.width, view.height, view.dpr);
    resetPreview();
    clearCanvas(baseContext);
    baseContext.drawImage(buffer, 0, 0);
    drag.replaceBase(view);
    drawSelection();
    drawDrag();
    // A resize, theme or Compare paint may have finished during a gesture.
    // Retain its updated pixels under the newest camera until settlement.
    if (!matchesTransform(view.camera)) {
      moveRetainedLayers(createViewportProjection(view.rect, bounds, transform));
      if (!gestures.size) restorePreview();
    }
    mountElement.dataset.canvasDetail = detail;
    onPaintComplete?.({ initial, detail, visibleNodeCount, visibleCount });
  }

  function sameSize(rect) {
    return paintedView?.width === rect.width && paintedView.height === rect.height &&
      paintedView.dpr === deviceScale(window.devicePixelRatio, rect.width, rect.height);
  }

  function resize() {
    if (!paintIsCurrent()) return;
    const rect = getViewportRect();
    if (sameSize(rect)) return;
    paint();
  }

  function dprChanged() { watchDpr(); resize(); }

  function watchDpr() {
    resolution?.removeEventListener?.("change", dprChanged);
    resolution = window.matchMedia?.(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    resolution?.addEventListener?.("change", dprChanged);
  }

  function drawSelection() {
    if (!selection.hasContent() && overlay.style.display === "none") return;
    showLayer(overlay, selection.draw(paintedView, detail, drag.getNodeId()));
  }

  function drawDrag() {
    const active = drag.getNodeId() !== null && paintedView.width > 0 && paintedView.height > 0;
    if (active || gesture.style.display !== "none") drag.draw(paintedView, detail);
    showLayer(gesture, active);
  }

  function scheduleSelection() {
    if (overlayFrame !== null || !paintedView) return;
    overlayFrame = requestFrame(() => {
      overlayFrame = null;
      drawWhileCurrent(drawSelection);
    });
  }

  function setSelection(value) {
    if (disposed || failed) return;
    selection.setSelection(value);
    scheduleSelection();
  }

  function setHighlights(value = {}) {
    if (disposed || failed) return;
    selection.setHighlights(value);
    if (Object.hasOwn(value, "compare")) {
      compare = value.compare ? normalizeCompare(value.compare) : null;
      paint();
    } else scheduleSelection();
  }

  function getCompareHighlights() {
    if (disposed || !compare) return null;
    // Lazy export readers must keep this revision without copying the entire diff.
    const { matchedNodeIds, unmatchedNodeIds, matchedNetNames } = compare;
    return Object.freeze({
      matchesNode: id => matchedNodeIds.has(id),
      isUnmatchedNode: id => unmatchedNodeIds.has(id),
      matchesNet: name => matchedNetNames.has(name)
    });
  }

  const hitWireLabel = (wire, x, y) => painter.hitWireLabel(baseContext, wire, x, y);

  function hitTest(clientX, clientY) {
    if (!paintIsCurrent() || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
    const rect = getViewportRect();
    if (clientX < rect.left || clientX > rect.left + rect.width || clientY < rect.top || clientY > rect.top + rect.height) return null;
    const projection = createViewportProjection(rect, bounds, transform);
    const point = projection.screenToScene(clientX, clientY);
    const tolerance = HIT_SCREEN_PIXELS / Math.max(projection.scale, MIN_HIT_SCALE);
    const showLabels = detail === "full" && getCanvasDetailLevel(projection.scale) === "full";
    return getSceneSpatialIndex(displayScene).hitTestPoint(point.x, point.y, tolerance, showLabels ? hitWireLabel : undefined);
  }

  function beginNodeDragPreview(nodeId, edgeIds) {
    if (!paintedView) return;
    drawWhileCurrent(() => {
      drag.begin(nodeId, edgeIds, paintedView);
      drawSelection();
      drawDrag();
    });
  }

  function updateNodeDragPreview(dx, dy) {
    if (!paintIsCurrent() || !drag.getNodeId()) return;
    drag.update(dx, dy);
    if (dragFrame !== null) return;
    dragFrame = requestFrame(() => {
      dragFrame = null;
      drawWhileCurrent(drawDrag);
    });
  }

  function endNodeDragPreview() {
    if (dragFrame !== null) cancelFrame(dragFrame);
    dragFrame = null;
    drawWhileCurrent(() => {
      drag.end();
      showLayer(gesture, false);
      scheduleSelection();
    });
  }

  function drawWhileCurrent(draw) {
    if (!paintIsCurrent()) return;
    try { draw(); } catch (error) { paintFailed(error); }
  }

  function contextLost() {
    if (!paintIsCurrent()) return;
    const error = canvasContextError();
    deactivate();
    onContextLost?.(error);
  }

  function paintFailed(error) {
    if (!paintIsCurrent()) return;
    deactivate();
    onError?.(error);
  }

  function deactivate() {
    failed = true;
    renderer.cancel();
    painting = false;
    if (overlayFrame !== null) cancelFrame(overlayFrame);
    if (dragFrame !== null) cancelFrame(dragFrame);
    overlayFrame = dragFrame = null;
    observer?.disconnect();
    resolution?.removeEventListener?.("change", dprChanged);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    deactivate();
    for (const canvas of allCanvases) {
      canvas.removeEventListener("contextlost", contextLost);
      canvas.width = canvas.height = 0;
      canvas.remove();
    }
    a11y.remove();
  }

  return Object.freeze({
    backend: "canvas", mountElement, getViewportRect, getTransform: () => transform, matchesTransform, getSelection: selection.getSelection,
    getCounterpart: () => disposed ? null : selection.getCounterpart(), getCompareHighlights,
    getMappingHighlights: () => new Map(disposed ? [] : compare?.mappingKinds),
    getContentBounds: () => disposed ? null : bounds, getMountIdentity: () => disposed ? null : mountElement,
    getPresentationElement: () => disposed ? null : mountElement, needsResizeRepaint: () => !disposed,
    isCompositedViewport: () => !disposed,
    setTransform, setGesturePreview, setSelection, setHighlights, hitTest,
    screenToViewport: (x, y) => disposed ? null : plot().screenToViewport(x, y),
    screenToScene: (x, y) => disposed ? null : plot().screenToScene(x, y),
    sceneToScreen: (x, y) => disposed ? null : plot().sceneToScreen(x, y),
    beginNodeDragPreview, updateNodeDragPreview, endNodeDragPreview, dispose,
    refreshTheme() { if (paintIsCurrent()) { painter.refreshTheme(); paint(); } },
    inspect: () => Object.freeze({ visibleNodeCount, visibleCount, detail, painting, selection: selection.getSelection() })
  });
}

function createLayer(document, name) {
  const canvas = document.createElement("canvas");
  canvas.className = `schematic-canvas-${name}`;
  canvas.setAttribute("aria-hidden", "true");
  Object.assign(canvas.style, LAYER_STYLE);
  if (name !== "base") canvas.style.display = "none";
  return canvas;
}

function createAccessibilityProxy(document, ariaLabel) {
  const element = document.createElement("div");
  element.className = "schematic-a11y-proxy";
  element.tabIndex = 0;
  element.setAttribute("role", "img");
  element.setAttribute("aria-label", ariaLabel);
  Object.assign(element.style, { position: "absolute", inset: "0", pointerEvents: "none", outlineOffset: "-2px" });
  return element;
}

function getContext(canvas) {
  let context;
  try { context = canvas.getContext("2d"); } catch (error) { throw canvasContextError(error); }
  if (!context) throw canvasContextError();
  return context;
}

function canvasContextError(cause) {
  return Object.assign(new Error("Canvas 2D context is unavailable", cause && { cause }), { code: "render.canvas-context-lost" });
}

function deviceScale(value, width, height) {
  return Math.min(Number.isFinite(value) && value > 0 ? value : 1, MAX_CANVAS_SIDE / Math.max(1, width, height));
}

function resizeCanvas(canvas, width, height, dpr) {
  const physicalWidth = Math.max(1, Math.min(MAX_CANVAS_SIDE, Math.ceil(width * dpr)));
  const physicalHeight = Math.max(1, Math.min(MAX_CANVAS_SIDE, Math.ceil(height * dpr)));
  if (canvas.width !== physicalWidth) canvas.width = physicalWidth;
  if (canvas.height !== physicalHeight) canvas.height = physicalHeight;
}

function normalizeTransform(value) {
  const { x, y, scale } = value || INITIAL_TRANSFORM;
  return Object.freeze({ x: Number.isFinite(x) ? x : 0, y: Number.isFinite(y) ? y : 0,
    scale: Number.isFinite(scale) && scale > 0 ? scale : 1 });
}

function normalizeCompare({ matchedNodeIds, unmatchedNodeIds, matchedNetNames, mappingKinds }) {
  const allowed = new Set(CELL_MAPPING_CHANGES);
  return { matchedNodeIds: new Set(matchedNodeIds), unmatchedNodeIds: new Set(unmatchedNodeIds), matchedNetNames: new Set(matchedNetNames),
    mappingKinds: new Map([...mappingKinds || []].filter(([id, kind]) => typeof id === "string" && allowed.has(kind))) };
}
