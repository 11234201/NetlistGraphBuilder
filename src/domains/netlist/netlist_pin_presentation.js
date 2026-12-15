import { getPortDisplayLabel } from "../../layout/nodeGeometry.js";
import { formatPinConversion } from "../../analysis/definition_inspection.js";
import { formatPortSelection } from "../../analysis/output_coverage.js";
import { formatConnectionRange } from "../../analysis/signal_connection_summaries.js";

// Bound repeated Bits tooltips independently of the declaration width.
const MAX_TOOLTIP_RANGES = 4;
export function outputCoverageTooltip(node) {
  const coverage = node?.outputCoverage;
  if (!coverage) return "";
  const { declaredWidth, visible, driven, undriven } = coverage;
  const describe = indices => {
    if (Number.isSafeInteger(node.ref?.bitIndex) && indices.length > MAX_TOOLTIP_RANGES) {
      return Math.abs(indices[0] - indices.at(-1)) + 1 === indices.length
        ? formatConnectionRange(indices[0], indices.at(-1)) : `${indices.length} bits`;
    }
    return formatPortSelection(indices, MAX_TOOLTIP_RANGES);
  };
  return `${node.label} · declared ${declaredWidth} bits · visible ${describe(visible)} · driven ${describe(driven)} · undriven ${describe(undriven)}`;
}

export function pinConversionLabels(node) {
  let labels;
  for (const descriptor of node.portDescriptors || []) {
    if (descriptor.connectionConversion) {
      (labels ??= new Map()).set(descriptor.pin, formatPinConversion(descriptor.connectionConversion));
    }
  }
  return labels;
}

// Committed pin geometry is shared by SVG and paint bounds. These descriptors
// contain numbers/text only; callers decide whether to create SVG primitives.
export function getNetlistPinPresentation(node, port, { operatorShape, portLabels, pinDecorations, topPortCount = 0 } = {}) {
  const px = round(node.x + port.x), py = round(node.y + port.y);
  const isOutput = port.direction === "output";
  const side = port.side || (isOutput ? "right" : "left");
  const vertical = side === "top" || side === "bottom";
  const decoration = pinDecorations?.get(port.rawPin ?? port.pin);
  const tangentClearance = vertical ? Math.min(port.x, node.width - port.x) : Math.min(port.y, node.height - port.y);
  const scale = Math.max(0, Math.min(1, (vertical ? node.height : node.width) / 48,
    (vertical ? node.width : node.height) / 20, tangentClearance / 5));
  const radius = Math.floor(5 * scale * 10) / 10;
  const depth = decoration?.clock ? (decoration.low ? radius * 2 : 0) + 8 * scale : decoration?.low ? radius * 2 : 0;
  const pinFont = Math.min(9, vertical ? node.height / 6 : node.height / 2);
  const contactY = operatorShape === "triangle" && vertical
    ? node.y + (side === "top" ? node.height * (port.x / node.width) / 2 : node.height - node.height * (port.x / node.width) / 2) : py;
  const decorationInset = decoration ? depth + 6 : 6;
  const triangleControl = operatorShape === "triangle" && vertical;
  const labelX = triangleControl ? px + radius + 4 : vertical ? px : side === "right" ? px - decorationInset : px + decorationInset;
  const labelY = triangleControl ? side === "top" ? Math.max(node.y + pinFont, contactY - 4)
    : Math.min(node.y + node.height - 2, contactY + pinFont + 4) : side === "top" ? Math.min(node.y + node.height - 2,
    contactY + (operatorShape === "trapezoid" ? 27 : depth + pinFont + 4))
    : side === "bottom" ? Math.max(node.y + pinFont, contactY - depth - 4) : py + pinFont / 3;
  const anchor = triangleControl ? "start" : vertical ? "middle" : side === "right" ? "end" : "start";
  const displayLabel = getPortDisplayLabel(port);
  const shortPin = portLabels?.get(port.rawPin ?? port.pin);
  const slot = shortPin ? getNetlistPortSlotSuffix(port) : "";
  const labelWidth = port.busWidth ?? (slot ? null : shortPin?.width);
  const visibleLabel = shortPin ? getPortDisplayLabel({ pin: shortPin.name + slot, busWidth: labelWidth }) : displayLabel;
  const fitTopLabel = topPortCount > 0 && port.side === "top";
  const labelSpace = Math.max(1, triangleControl ? node.x + node.width - labelX - 6
    : fitTopLabel ? node.width / (topPortCount + 1) - 7 : node.width / 2 - decorationInset - 6);
  const textLength = visibleLabel.length * 5.5 > labelSpace ? round(labelSpace) : undefined;
  const inward = side === "right" ? { x: -1, y: 0 } : side === "top" ? { x: 0, y: 1 }
    : side === "bottom" ? { x: 0, y: -1 } : { x: 1, y: 0 };
  const bubbleY = operatorShape === "triangle" && vertical ? contactY - inward.y * radius : py + inward.y * radius;
  const bubble = decoration?.low || isOutput && node.outputBubble === true;
  return { px, py, isOutput, side, vertical, decoration, scale, radius, inward,
    markerX: decoration?.low ? round(px + inward.x * radius) : isOutput && node.outputBubble === true ? round(px + 5) : px,
    markerY: decoration?.low ? round(bubbleY) : py,
    markerRadius: bubble ? decoration?.low ? round(radius) : 5 : round(Math.max(0, Math.min(2.4, tangentClearance))),
    bubble: Boolean(bubble), clock: Boolean(decoration?.clock), clockOffset: decoration?.low ? radius * 2 : 0,
    displayLabel, visibleLabel, labelX, labelY, anchor, textLength,
    fontSize: pinFont < 9 ? round(pinFont) : 9, compactFont: pinFont < 9 };
}

export function getNetlistPortSlotSuffix(port) {
  if (!port.rawPin || port.pin === port.rawPin || port.pin === `\\${port.rawPin}`) return "";
  return String(port.pin || "").match(/\{\d+\}$/)?.[0] || "";
}

function round(value) { return Math.round(value * 10) / 10; }
