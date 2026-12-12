import { normalizeWorldBounds } from "../foundation/world_bounds.js";
import { estimateWireLabelViewportWidth, getWireLabelBox } from "../layout/wireLabelPolicy.js";

const MINIMUM_WIDTH = 640;
const MINIMUM_HEIGHT = 420;
const PRESENTATION_MARGIN = 16;
const BOUNDS_CODE = "render.scene-bounds-invalid";
const BOUNDS_OPTIONS = Object.freeze({ code: BOUNDS_CODE });
const EMPTY_ITEMS = Object.freeze([]);

// Old width/height-only scenes retain their zero-origin presentation. Signed
// rectangles expand around their own centre, without adding the world origin.
export function getScenePresentationBounds(value) {
  const bounds = normalizeWorldBounds(value, BOUNDS_OPTIONS);
  const legacy = !Object.hasOwn(value, "x") && !Object.hasOwn(value, "y");
  const width = Math.max(MINIMUM_WIDTH, legacy ? Math.ceil(bounds.width) : bounds.width);
  const height = Math.max(MINIMUM_HEIGHT, legacy ? Math.ceil(bounds.height) : bounds.height);
  return normalizeWorldBounds({ x: legacy ? 0 : bounds.x - (width - bounds.width) / 2,
    y: legacy ? 0 : bounds.y - (height - bounds.height) / 2, width, height }, BOUNDS_OPTIONS);
}

// This pass consumes committed geometry and inexpensive presentation metrics.
// It must never ask lazy Scene/DisplayScene readers to construct SVG symbols.
export function getSchematicPaintBounds(graph, wires, { getNodePaintBounds, readWirePaintBounds = getWirePaintBounds, background } = {}) {
  const envelope = createPaintEnvelope();
  if (Object.hasOwn(graph, "bounds")) envelope.include(graph.bounds);
  for (const node of graph.nodes || []) envelope.include(getNodePaintBounds ? getNodePaintBounds(node) : node);
  for (const wire of wires) envelope.include(readWirePaintBounds(wire));
  includeBackground(envelope, background);
  return getScenePresentationBounds(envelope.bounds(PRESENTATION_MARGIN));
}

export function getWireLabelPaintBox(wire) {
  if (wire.showLabel === false || !wire.label || !wire.labelPoint) return null;
  return getWireLabelBox(wire.labelPoint, estimateWireLabelViewportWidth(wire.label), wire.labelAnchor || "start");
}

export function getWirePaintBounds(wire) {
  const radius = Math.max(6, (wire.appearance?.strokeWidth || 1.6) * 4 / 3 + 0.1);
  const points = wire.paintPoints || wire.points || EMPTY_ITEMS;
  const labelBox = getWireLabelPaintBox(wire);
  if (points.length === 2 && !labelBox &&
      (!wire.junctions || Array.isArray(wire.junctions) && wire.junctions.length === 0) &&
      (!wire.arrowPoints || Array.isArray(wire.arrowPoints) && wire.arrowPoints.length === 0)) {
    const a = points[0], b = points[1];
    if (!Number.isFinite(a?.x) || !Number.isFinite(a?.y) || !Number.isFinite(b?.x) || !Number.isFinite(b?.y) ||
        !Number.isFinite(radius)) invalidBounds();
    const left = Math.min(a.x, b.x) - radius, top = Math.min(a.y, b.y) - radius;
    return normalizeWorldBounds({ x: left, y: top, width: Math.max(a.x, b.x) + radius - left,
      height: Math.max(a.y, b.y) + radius - top }, BOUNDS_OPTIONS);
  }
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  const diameter = radius * 2;
  for (let group = 0; group < 3; group++) {
    const values = group === 0 ? points : group === 1 ? wire.junctions || EMPTY_ITEMS : wire.arrowPoints || EMPTY_ITEMS;
    for (const point of values) {
      if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y) || !Number.isFinite(diameter)) invalidBounds();
      const x = point.x - radius, y = point.y - radius, pointRight = x + diameter, pointBottom = y + diameter;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(pointRight) || !Number.isFinite(pointBottom)) invalidBounds();
      left = Math.min(left, x); top = Math.min(top, y);
      right = Math.max(right, pointRight); bottom = Math.max(bottom, pointBottom);
    }
  }
  if (labelBox) {
    const box = labelBox;
    if (!Number.isFinite(box.left) || !Number.isFinite(box.top) || !Number.isFinite(box.right) || !Number.isFinite(box.bottom) ||
        !Number.isFinite(box.right - box.left) || !Number.isFinite(box.bottom - box.top)) invalidBounds();
    left = Math.min(left, box.left); top = Math.min(top, box.top);
    right = Math.max(right, box.right); bottom = Math.max(bottom, box.bottom);
  }
  return left === Infinity ? { x: 0, y: 0, width: 0, height: 0 }
    : normalizeWorldBounds({ x: left, y: top, width: right - left, height: bottom - top }, BOUNDS_OPTIONS);
}

export function createPaintEnvelope() {
  return new PaintEnvelope();
}

// Completed scenes share these prototype methods. Check finite rectangles on
// each inclusion, but allocate normalized records only at result/error bounds.
class PaintEnvelope {
  constructor() {
    this.left = Infinity;
    this.top = Infinity;
    this.right = -Infinity;
    this.bottom = -Infinity;
  }

  include(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) invalidBounds();
    this.includeRect(value.x === undefined ? 0 : value.x, value.y === undefined ? 0 : value.y, value.width, value.height);
  }

  includeRect(x, y, width, height) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height) ||
        width < 0 || height < 0) invalidBounds();
    const right = x + width, bottom = y + height;
    if (!Number.isFinite(right) || !Number.isFinite(bottom)) invalidBounds();
    this.left = Math.min(this.left, x);
    this.top = Math.min(this.top, y);
    this.right = Math.max(this.right, right);
    this.bottom = Math.max(this.bottom, bottom);
  }

  point(x, y, radius = 0) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(radius) || radius < 0) invalidBounds();
    this.includeRect(x - radius, y - radius, radius * 2, radius * 2);
  }

  text(value, x, y, fontSize, anchor = "start", maximumWidth) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(fontSize) || fontSize < 0) invalidBounds();
    const width = Number.isFinite(maximumWidth) ? maximumWidth : String(value ?? "").length * fontSize;
    const textLeft = anchor === "end" ? x - width : anchor === "middle" ? x - width / 2 : x;
    this.includeRect(textLeft - 2, y - fontSize * 1.3 - 2, width + 4, fontSize * 1.7 + 4);
  }

  bounds(padding = 0) {
    if (this.left === Infinity) return { x: 0, y: 0, width: 0, height: 0 };
    return normalizeWorldBounds({ x: this.left - padding, y: this.top - padding,
      width: this.right - this.left + padding * 2, height: this.bottom - this.top + padding * 2 }, BOUNDS_OPTIONS);
  }
}

function invalidBounds() {
  // Preserve the canonical bounded error/code/diagnostic without copying any
  // arbitrary scene data or allocating validation records on the normal path.
  normalizeWorldBounds(null, BOUNDS_OPTIONS);
}

function includeBackground(envelope, items) {
  for (const item of items || EMPTY_ITEMS) {
    if (item.type !== "element") continue;
    const a = item.attributes || {};
    if (item.tag === "rect") {
      envelope.includeRect(a.x - 2, a.y - 2, Number(a.width) + 4, Number(a.height) + 4);
    } else if (item.tag === "text") {
      let value = "";
      for (const child of item.children || EMPTY_ITEMS) value += child.value || "";
      envelope.text(value, Number(a.x), Number(a.y), Number(a["font-size"] || 12), a["text-anchor"]);
    }
    includeBackground(envelope, item.children);
  }
}
