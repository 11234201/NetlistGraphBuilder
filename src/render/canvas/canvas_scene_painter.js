import { createCanvasPrimitivePainter, paintSelectionRim } from "./canvas_primitive_painter.js";
import { CELL_MAPPING_CHANGES } from "../../contracts/provider_snapshot.js";
export { getViewportDetailLevel as getCanvasDetailLevel } from "../../foundation/viewport_detail.js";

const REGISTER_KIND = /^(?:dff|sdff|register|latch)/i;
const PIN_MARKER = /(?:^|\s)(?:pin-dot|pin-bubble)(?:\s|$)/;
const COMPARE_CLASS = Object.freeze({ matched: "is-compare-match", unmatched: "is-compare-unmatched" });
const MAPPING_CLASS = Object.freeze(Object.fromEntries(CELL_MAPPING_CHANGES.map(kind => [kind, "is-mapping-" + kind])));
const highlightClass = (group, kind) =>
  (kind === "unmatched" ? COMPARE_CLASS.unmatched + " " : "") + (group || "is-selected");

export function createCanvasScenePainter(theme, { Path, onWarning } = {}) {
  const primitives = createCanvasPrimitivePainter(theme, Path);
  let colors = null;
  const failedItems = new WeakSet();
  const failedLabelHits = new WeakSet();
  const nodeColorKeys = new WeakMap();
  const matchedIndexes = [], unmatchedIndexes = [];
  let wireLabels = new WeakMap();

  function drawBackground(context, items) {
    for (const item of items) {
      try {
        primitives.paint(context, item);
      } catch (error) { warn(item, error, "background"); }
    }
  }

  function drawNode(context, node, detail, compareKind, mappingKind) {
    if (detail === "overview") drawOverviewNode(context, node, compareKind, mappingKind);
    else drawSymbolNode(context, node, detail, compareKind, mappingKind);
  }

  function drawOverviewNode(context, node, compareKind, mappingKind, lastFillStyle) {
    if (node.kind === "input" || node.kind === "output" || node.kind === "focus-input" || node.kind === "focus-output") {
      // Port primitives can change fillStyle. Invalidate the batch's last color.
      drawSymbolNode(context, node, "overview", compareKind, mappingKind);
      return;
    }
    colors ??= theme.readOverview();
    let color = (mappingKind && Object.hasOwn(MAPPING_CLASS, mappingKind) && colors.mapping?.[mappingKind]) || colors[compareKind];
    if (!color) {
      let key = nodeColorKeys.get(node);
      if (!key) nodeColorKeys.set(node, key = nodeColorKey(node));
      color = colors[key];
    }
    if (color !== lastFillStyle) context.fillStyle = color;
    context.fillRect(node.x, node.y, node.width, node.height);
    return color;
  }

  function drawSymbolNode(context, node, detail, compareKind, mappingKind) {
    colors ??= theme.readOverview();
    const mappingClass = Object.hasOwn(MAPPING_CLASS, mappingKind) ? MAPPING_CLASS[mappingKind] : undefined;
    if (failedItems.has(node)) { drawFallbackNode(context, node, colors.node); return; }
    try {
      const groupClass = [COMPARE_CLASS[compareKind], mappingClass].filter(Boolean).join(" ");
      primitives.paint(context, node.symbolSpec, { secondaryText: detail === "full", groupClass });
    } catch (error) {
      warn(node, error, "node");
      drawFallbackNode(context, node, colors.node);
    }
  }

  function drawWire(context, wire, detail, compareKind) {
    colors ??= theme.readOverview();
    if (failedItems.has(wire)) {
      drawStraightWires(context, [wire], 0, 1, wire.strokeWidth || 1.6, colors.wire);
      return;
    }
    try {
      const label = primitives.paint(context, wire.paintSpec, { wireWidth: wire.strokeWidth, secondaryText: detail === "full",
        groupClass: COMPARE_CLASS[compareKind] });
      if (label) wireLabels.set(wire, label);
      else if (wire.label) wireLabels.delete(wire);
    } catch (error) {
      warn(wire, error, "wire");
      drawStraightWires(context, [wire], 0, 1, wire.strokeWidth || 1.6, colors.wire);
    }
  }

  function hitWireLabel(context, wire, x, y) {
    const label = wireLabels.get(wire);
    if (!label || failedItems.has(wire)) return null;
    try {
      const { attributes, style } = label;
      const metrics = measureWireLabel(context, wire.label, style.font);
      const left = attributes.x - (style.align === "right" ? metrics.width : style.align === "center" ? metrics.width / 2 : 0);
      if (x < left || x > left + metrics.width || y < attributes.y - metrics.ascent || y > attributes.y + metrics.descent) return null;
      const netName = attributes["data-wire-hit-net"] ?? wire.selectionNet ?? wire.net;
      const edgeId = attributes["data-wire-hit-edge-id"] ?? wire.primaryEdgeId ?? wire.logicalEdgeIds[0] ?? wire.id;
      return netName ? { kind: "wire", wireId: wire.id, netName, edgeId } : null;
    } catch (error) {
      // The line and its own hit area remain valid if measuring text fails.
      warn(wire, error, "wire-label", failedLabelHits);
      return null;
    }
  }

  function drawOverviewWires(context, wires, first, last, scale, indexes = null, matchedNetNames) {
    colors ??= theme.readOverview();
    if (matchedNetNames) {
      // Keep only numeric positions from a bounded chunk, never scene objects.
      let matched = 0, unmatched = 0;
      for (let position = first; position < last; position++) {
        const index = indexes?.[position] ?? position;
        const wire = wires[index];
        if (matchedNetNames.has(wire.selectionNet ?? wire.net)) matchedIndexes[matched++] = index;
        else unmatchedIndexes[unmatched++] = index;
      }
      drawStraightWires(context, wires, 0, matched, 1 / scale, colors.matched, matchedIndexes);
      drawStraightWires(context, wires, 0, unmatched, 1 / scale, colors.unmatched, unmatchedIndexes);
      return;
    }
    drawStraightWires(context, wires, first, last, 1 / scale, colors.wire, indexes);
  }

  function drawNodeHighlight(context, node, detail, { kind = "selected", pins, outline = true, groupClass, selected, scale = 1 } = {}) {
    colors ??= theme.readOverview();
    const selectionRim = selected && { color: colors.selected, scale };
    if (detail === "overview" || failedItems.has(node)) {
      if (!outline) return;
      const style = groupClass && theme.read("rect", { class: "node-shape" }, "node " + groupClass);
      context.strokeStyle = style?.stroke || colors.selected;
      context.lineWidth = style?.width || 2.6;
      context.setLineDash(kind === "unmatched" ? [5, 3] : []);
      if (selectionRim) paintSelectionRim(context, selectionRim, () => context.strokeRect(node.x, node.y, node.width, node.height));
      context.strokeRect(node.x, node.y, node.width, node.height);
      return;
    }
    try {
      primitives.paint(context, node.symbolSpec, {
        groupClass: highlightClass(groupClass, kind),
        selectionRim,
        accept(attributes) {
          if (outline && groupClass && attributes.class === "node-shape") return "outline";
          if (outline && selectionRim && attributes.class === "gate-extra-shape") return "outline";
          if (outline && !groupClass && attributes.class === "node-selection-outline") return "outline";
          return PIN_MARKER.test(attributes.class) && pickPin(pins, attributes) ? "pin" : false;
        }
      });
    } catch (error) {
      warn(node, error, "node");
    }
  }

  function drawWireHighlight(context, wire, detail, scale, kind = "selected", groupClass, selected) {
    colors ??= theme.readOverview();
    const selectionRim = selected && { color: colors.selected, scale };
    if (detail === "overview" || failedItems.has(wire)) {
      const style = (groupClass || kind === "unmatched") &&
        theme.read("path", { class: "wire" }, "edge " + highlightClass(groupClass, kind), wire.strokeWidth);
      drawStraightWires(context, [wire], 0, 1, Math.max(style?.width || wire.strokeWidth || 1.6, 2 / scale),
        style?.stroke || colors.selected, null, selectionRim, style?.dash);
      return;
    }
    try {
      primitives.paint(context, wire.paintSpec, { groupClass: highlightClass(groupClass, kind), wireWidth: wire.strokeWidth,
        selectionRim, accept: attributes => attributes.class === "wire" && "outline" });
    } catch (error) {
      warn(wire, error, "wire");
    }
  }

  function drawOverviewHighlights(context, wires, scale, groupClass, selected, matchedNetNames) {
    colors ??= theme.readOverview();
    const selectionRim = selected && { color: colors.selected, scale };
    function draw(items, kind) {
      if (!items.length) return;
      const style = (groupClass || kind === "unmatched") &&
        theme.read("path", { class: "wire" }, "edge " + highlightClass(groupClass, kind));
      drawStraightWires(context, items, 0, items.length, Math.max(style?.width || 0, 2 / scale), style?.stroke || colors.selected,
        null, selectionRim, style?.dash);
    }
    if (!matchedNetNames) return draw(wires);
    const matched = [], unmatched = [];
    for (const wire of wires) (matchedNetNames.has(wire.selectionNet ?? wire.net) ? matched : unmatched).push(wire);
    draw(matched, "matched");
    draw(unmatched, "unmatched");
  }

  function warn(item, error, primitiveType, failures = failedItems) {
    if (failures.has(item)) return;
    failures.add(item);
    try { onWarning?.(error, { primitiveType, itemId: item.id }); } catch { /* The owning reporter must not interrupt paint. */ }
  }

  function refreshTheme() {
    theme.clear();
    primitives.resetStyles();
    wireLabels = new WeakMap();
    colors = null;
  }

  return Object.freeze({ drawNode, drawOverviewNode, drawWire, hitWireLabel, drawOverviewWires, drawNodeHighlight, drawWireHighlight, drawBackground,
    drawOverviewHighlights, refreshTheme });
}

function measureWireLabel(context, text, font) {
  context.save();
  try {
    context.font = font;
    context.textBaseline = "alphabetic";
    const metrics = context.measureText(text);
    const ascent = metrics.fontBoundingBoxAscent ?? metrics.actualBoundingBoxAscent;
    const descent = metrics.fontBoundingBoxDescent ?? metrics.actualBoundingBoxDescent;
    if (![metrics.width, ascent, descent].every(Number.isFinite) || metrics.width < 0) {
      throw new RangeError("Invalid Canvas wire label measurement");
    }
    return { width: metrics.width, ascent, descent };
  } finally { context.restore(); }
}

export function traceWirePoints(context, points) {
  context.moveTo(points[0].x, points[0].y);
  for (let index = 1; index < points.length; index++) context.lineTo(points[index].x, points[index].y);
}

function nodeColorKey(node) {
  if (node.timingClass === "timing-critical") return "critical";
  if (node.isHinst) return "module";
  if (REGISTER_KIND.test(node.gateKind || "")) return "register";
  return "node";
}

function drawStraightWires(context, wires, first, last, width, color, indexes = null, selectionRim, dash = []) {
  if (first === last) return;
  context.globalAlpha = 1;
  context.strokeStyle = color;
  context.lineWidth = width;
  context.lineCap = "butt";
  context.lineJoin = "round";
  context.setLineDash(dash);
  context.beginPath();
  for (let position = first; position < last; position++) {
    const wire = wires[indexes ? indexes[position] : position];
    traceWirePoints(context, wire.paintPoints || wire.points);
  }
  if (selectionRim) paintSelectionRim(context, selectionRim, () => context.stroke());
  context.stroke();
}

function pickPin(pins, attributes) {
  return pins?.has(attributes["data-pin-terminal"]) || pins?.has(attributes["data-pin-name"]);
}

function drawFallbackNode(context, node, color) {
  context.globalAlpha = 1;
  context.strokeStyle = color;
  context.lineWidth = 1.4;
  context.setLineDash([]);
  context.strokeRect(node.x, node.y, node.width, node.height);
}
