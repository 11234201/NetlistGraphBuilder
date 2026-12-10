import { createViewportProjection, formatViewportTransform } from "../foundation/viewport.js";
import { createNodeDragPreview } from "./nodeDragPreview.js";
import { readPinHierarchyHit } from "./pin_hierarchy_hit.js";
import { paintSchematicViewport, schematicViewportRect } from "./schematic_viewport.js";
import { paintSvgCompare, setSvgSelection } from "./svg_viewport_selection.js";

const gestureClasses = Object.freeze({ pan: "is-vector-panning", wheel: "is-vector-zooming" });
const initialTransform = Object.freeze({ x: 0, y: 0, scale: 1 });
const viewportTransformPattern = /^scale\(([^)]+)\) translate\(([^ ]+) ([^)]+)\)$/;

export function createSvgViewportHost(mountElement, { readSvg = () => readDrawing(mountElement) } = {}) {
  let disposed = false;
  let preview = null;
  const getSvg = () => disposed ? null : readSvg();
  const getPresentationElement = () => {
    if (disposed) return null;
    const svg = getSvg();
    const content = svg?.firstElementChild;
    if (content?.classList.contains("schematic-content")) return content;
    return svg?.querySelector?.(".schematic-content") || mountElement?.querySelector?.(".schematic-content");
  };
  const getContentBounds = () => {
    const box = getSvg()?.viewBox?.baseVal;
    return box ? { x: box.x ?? 0, y: box.y ?? 0, width: box.width, height: box.height } : null;
  };
  const getViewportRect = () => schematicViewportRect(getSvg());
  const isCompositedViewport = () => Boolean(getSvg()?.hasAttribute?.("data-composited-viewport"));
  const readTransform = () => getPresentationElement()?.getAttribute?.("transform");
  function getTransform() {
    const values = viewportTransformPattern.exec(readTransform());
    if (!values) return { ...initialTransform };
    const [scale, x, y] = values.slice(1).map(Number);
    return { x: x * scale, y: y * scale, scale };
  }
  const projection = () => {
    const bounds = getContentBounds(), rect = getViewportRect();
    return bounds && rect ? createViewportProjection(rect, bounds, getTransform()) : null;
  };
  function transformPoint(x, y, toScene) {
    if (disposed) return null;
    const svg = getSvg();
    if (!svg) return null;
    const matrix = getPresentationElement()?.getScreenCTM?.();
    const point = svg.createSVGPoint?.();
    if (matrix && point) {
      point.x = x;
      point.y = y;
      return point.matrixTransform(toScene ? matrix.inverse() : matrix);
    }
    return projection()?.[toScene ? "screenToScene" : "sceneToScreen"](x, y) || null;
  }
  function endNodeDragPreview() {
    preview?.clear();
    preview = null;
  }
  return Object.freeze({
    mountElement, backend: "svg",
    getPresentationElement, getMountIdentity: getSvg, getContentBounds, getViewportRect, getTransform,
    isCompositedViewport, needsResizeRepaint: isCompositedViewport,
    matchesTransform: value => readTransform() === formatViewportTransform(value),
    setTransform(value) {
      const content = getPresentationElement();
      if (content) paintSchematicViewport(content, value);
    },
    setGesturePreview(kind, active) {
      const svg = getSvg(), className = gestureClasses[kind];
      if (svg && className && !isCompositedViewport()) svg.classList?.toggle(className, active);
    },
    setSelection(selection) {
      if (disposed || !mountElement) return;
      setSvgSelection(getSvg() || mountElement, selection);
    },
    setHighlights(spec = {}) {
      if (disposed || !mountElement) return;
      if (Object.hasOwn(spec, "counterpart")) {
        setSvgSelection(getSvg() || mountElement, spec.counterpart, "is-compare-counterpart");
      }
      if (Object.hasOwn(spec, "compare")) paintSvgCompare(mountElement, spec.compare);
    },
    hitTest(clientX, clientY, target) {
      if (disposed) return null;
      if (!target && Number.isFinite(clientX) && Number.isFinite(clientY)) {
        target = mountElement?.ownerDocument?.elementFromPoint(clientX, clientY);
      }
      if (!target || mountElement?.contains?.(target) === false) return null;
      return readSvgHit(target);
    },
    screenToViewport(clientX, clientY) {
      const bounds = getContentBounds(), rect = getViewportRect();
      return bounds && rect ? createViewportProjection(rect, bounds).screenToViewport(clientX, clientY) : null;
    },
    screenToScene: (x, y) => transformPoint(x, y, true),
    sceneToScreen: (x, y) => transformPoint(x, y, false),
    beginNodeDragPreview(nodeId, edgeIds, startPosition = initialTransform) {
      endNodeDragPreview();
      if (disposed || !mountElement) return;
      preview = createNodeDragPreview(mountElement, null, nodeId, startPosition, edgeIds);
      return preview;
    },
    updateNodeDragPreview(dx, dy) { preview?.offset(dx, dy); },
    endNodeDragPreview,
    dispose() {
      if (disposed) return;
      endNodeDragPreview();
      disposed = true;
    }
  });
}

function readDrawing(mount) {
  const first = mount?.firstElementChild;
  return first?.localName === "svg" ? first : mount?.querySelector?.("svg");
}

export function readSvgHit(target) {
  const tap = target.closest?.("[data-bus-tap-net]");
  const side = target.closest?.("[data-compare-side]")?.dataset.compareSide;
  const nodeId = target.closest?.("[data-node-id]")?.dataset.nodeId;
  if (tap) return { kind: "bus-tap", nodeId, side, netName: tap.dataset.busTapNet };
  const commonNet = target.closest?.("[data-bus-common-net]")?.dataset.busCommonNet;
  if (commonNet) return { kind: "wire", nodeId, side, netName: commonNet };
  const terminal = readPinHierarchyHit(target);
  if (terminal) return terminal;
  if (nodeId) return { kind: "node", nodeId, side };
  const edge = target.closest?.("[data-edge-id]");
  const hit = target.closest?.("[data-wire-hit-net]")?.dataset;
  const netName = hit?.wireHitNet ?? edge?.dataset.net;
  if (netName) return { kind: "wire", netName, edgeId: hit?.wireHitEdgeId ?? edge?.dataset.edgeId, side };
  return null;
}
