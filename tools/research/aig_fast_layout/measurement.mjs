// Research boundary only. Graphviz supplies text/shape dimensions; its placement
// and routes must never enter the candidate layout. This is not an independent
// font measurement implementation and cannot establish end-to-end speedup.
export const MEASUREMENT_PROVENANCE = Object.freeze({
  schema: "aig-baseline-measurement.v1",
  source: "Graphviz curve-geometry.v1 node dimensions and drawing primitives",
  independentFontMeasurement: false,
  referencePositionsRetained: false,
  referenceRoutesRetained: false,
  relativeCoordinateDecimals: 6,
  performanceScope: "Layout-only comparison; Graphviz measurement and reference layout acquisition are excluded."
});

const kinds = new Set(["pi", "po", "and", "constant", "boundary"]);
const anchors = new Set(["start", "middle", "end"]);
const byId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

function fail(message, context = {}) {
  throw Object.assign(new Error(message), {
    name: "AigMeasurementError", code: "AIG_MEASUREMENT_INVALID",
    operation: "create-measured-aig", ...context
  });
}

function finite(value, label, context, positive = false) {
  if (!Number.isFinite(value) || (positive && value <= 0)) fail(`Invalid ${label}`, context);
  return value;
}

// Subtraction of the same decimal offset at different reference locations can
// leave IEEE-754 noise. Round only the extracted measurement, not candidate
// positions or dimensions. Six decimals retain the precision of Graphviz
// drawing point commands while keeping dimensions exactly as supplied.
function measurementNumber(value, label, context) {
  const number = Number(finite(value, label, context).toFixed(MEASUREMENT_PROVENANCE.relativeCoordinateDecimals));
  return Object.is(number, -0) ? 0 : number;
}

function relativePoint(point, center, context) {
  if (!point || typeof point !== "object") fail("Missing shape/label point", context);
  return {
    x: measurementNumber(finite(point.x, "point x", context) - center.x, "relative x", context),
    y: measurementNumber(finite(point.y, "point y", context) - center.y, "relative y", context)
  };
}

function shapeMeasurement(shape, center, context) {
  if (shape?.type === "ellipse") {
    const point = relativePoint({ x: shape.cx, y: shape.cy }, center, context);
    finite(shape.rx, "ellipse radius x", context, true);
    finite(shape.ry, "ellipse radius y", context, true);
    return { type: "ellipse", cx: point.x, cy: point.y, rx: shape.rx, ry: shape.ry };
  }
  if (shape?.type === "polygon" && Array.isArray(shape.points) && shape.points.length >= 3) {
    return { type: "polygon", points: shape.points.map(point => relativePoint(point, center, context)) };
  }
  // Production AIG uses ellipse/triangle/box node outlines. Accepting an SVG
  // path without parsing every command would leak reference coordinates.
  fail(`Unsupported measured node shape: ${String(shape?.type)}`, context);
}

function labelMeasurement(label, center, context) {
  if (!label || typeof label.text !== "string" || typeof label.fontFamily !== "string"
    || !label.fontFamily || !anchors.has(label.textAnchor)) fail("Invalid node label metadata", context);
  finite(label.fontSize, "label font size", context, true);
  return { ...relativePoint(label, center, context), text: label.text, fontSize: label.fontSize,
    fontFamily: label.fontFamily, textAnchor: label.textAnchor };
}

function indexUnique(items, label) {
  if (!Array.isArray(items)) fail(`Expected ${label} array`);
  const indexed = new Map();
  for (const item of items) {
    if (!item || typeof item.id !== "string" || !item.id) fail(`Invalid ${label} identity`);
    if (indexed.has(item.id)) fail(`Duplicate ${label} identity`, { objectId: item.id });
    indexed.set(item.id, item);
  }
  return indexed;
}

export function createMeasuredDag(model, geometry) {
  if (!model || typeof model !== "object") fail("Expected AIG model");
  if (geometry?.kind !== "curve-geometry.v1") fail("Expected curve-geometry.v1 node measurements");
  const sourceNodes = indexUnique(model.nodes, "model node");
  const sourceEdges = indexUnique(model.edges, "model edge");
  const geometryNodes = indexUnique(geometry.nodes, "geometry node");
  const used = new Set();
  for (const edge of sourceEdges.values()) {
    const context = { edgeId: edge.id };
    if (!sourceNodes.has(edge.source) || !sourceNodes.has(edge.target)) fail("Edge references missing node", context);
    if (!Number.isSafeInteger(edge.slot) || edge.slot < 0 || edge.slot > 1 || typeof edge.inverted !== "boolean") {
      fail("Invalid AIG edge slot or polarity", context);
    }
    used.add(edge.source); used.add(edge.target);
  }
  const visible = [...sourceNodes.values()].filter(node => node.kind !== "constant" || model.focused || used.has(node.id));
  const expectedIds = new Set(visible.map(node => node.id));
  if (geometryNodes.size !== expectedIds.size || [...geometryNodes.keys()].some(id => !expectedIds.has(id))) {
    fail("Geometry node identity mismatch");
  }
  const nodes = visible.sort(byId).map(node => {
    const context = { nodeId: node.id };
    if (!kinds.has(node.kind)) fail("Unsupported AIG node kind", context);
    if (!Number.isSafeInteger(node.level) || node.level < 0) fail("Invalid AIG node level", context);
    if (node.boundaryDirection !== undefined && !["in", "out"].includes(node.boundaryDirection)) {
      fail("Invalid boundary direction", context);
    }
    const measured = geometryNodes.get(node.id);
    const center = measured.center;
    if (!center) fail("Missing measurement center", context);
    finite(center.x, "measurement center x", context); finite(center.y, "measurement center y", context);
    finite(measured.width, "node width", context, true); finite(measured.height, "node height", context, true);
    if (!Array.isArray(measured.shapes) || !measured.shapes.length || !Array.isArray(measured.labels)) {
      fail("Missing node shape or labels", context);
    }
    const shapes = measured.shapes.map(shape => shapeMeasurement(shape, center, context));
    const labels = measured.labels.map(label => labelMeasurement(label, center, context));
    const literal = String(node.label).split(/[\r\n]/).filter(Boolean);
    if (labels.length !== literal.length || labels.some((label, index) => label.text !== literal[index])) {
      fail("Node measurement label mismatch", context);
    }
    return { id: node.id, kind: node.kind, level: node.level,
      ...(node.boundaryDirection === undefined ? {} : { boundaryDirection: node.boundaryDirection }),
      width: measured.width, height: measured.height, shapes, labels };
  });
  const edges = [...sourceEdges.values()].sort(byId).map(({ id, source, target, slot, inverted }) => (
    { id, source, target, slot, inverted }));
  return { nodes, edges, focused: Boolean(model.focused), hasInputLevelOffsets: Boolean(model.hasInputLevelOffsets),
    measurement: { ...MEASUREMENT_PROVENANCE, nodeCount: nodes.length, edgeCount: edges.length } };
}
