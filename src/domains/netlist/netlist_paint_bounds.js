import { getLeafDisplayName, getPortDisplayLabel } from "../../layout/nodeGeometry.js";
import { createPaintEnvelope } from "../../render/scene_bounds.js";
import { getTimingBadgeLines, getTimingBadgeLayout } from "./netlist_scene_presentation.js";
import { getNetlistCellCaptions, getNetlistCaptionTextLength, getNetlistWiringCaption } from "./netlist_caption.js";
import { resolvePositionedNetlistNodeSymbol } from "./netlist_symbol_strategy.js";
import { getOperatorSymbolPresentation, getOperatorPresentationLabels } from "./operator_symbol_primitives.js";
import { getNetlistPinPresentation } from "./netlist_pin_presentation.js";
import { BUS_ADAPTER_RAIL_INSET } from "./netlist_bus_adapter_geometry.js";

const PORT_KINDS = new Set(["input", "output", "focus-input", "focus-output"]);
const EMPTY_ITEMS = Object.freeze([]);
const BODY_PAINT_RADIUS = 3.1;

// Conservative font-em metrics cover wide glyphs without creating the lazy SVG
// symbols or consulting DOM text measurement. Invisible tooltips are excluded.
export function getNetlistNodePaintBounds(node, presentationPolicy) {
  const port = PORT_KINDS.has(node.kind);
  const inputPort = node.kind === "input" || node.kind === "focus-input";
  const simple = port || node.kind === "constant" || node.kind === "implicit";
  const mode = presentationPolicy?.gateSymbolMode;
  const knownMode = mode === "rectangle" || mode === "conventional";
  if (!knownMode && node.operatorInfo) {
    const both = createPaintEnvelope();
    both.include(getNetlistNodePaintBounds(node, { gateSymbolMode: "rectangle" }));
    both.include(getNetlistNodePaintBounds(node, { gateSymbolMode: "conventional" }));
    return both.bounds();
  }
  const busAdapter = node.kind === "wiring" && (node.gateKind === "split" || node.gateKind === "join") && node.busAdapter;
  const symbol = !simple && node.kind !== "hub" && node.kind !== "wiring"
    ? resolvePositionedNetlistNodeSymbol(node, mode) : null;
  const operator = symbol && node.operatorInfo
    ? getOperatorSymbolPresentation({ node, gateSymbolMode: mode, symbolPolicy: symbol }) : null;
  const conventional = !operator && mode === "conventional" && symbol?.shape === "gate";
  const captions = node.kind === "cell" && !operator ? getNetlistCellCaptions(node) : null;
  const contained = getContainedCellBounds(node, captions, conventional);
  if (contained) return contained;
  const envelope = createPaintEnvelope();
  const { x, y, width, height } = node;
  envelope.include(node);
  envelope.includeRect(x - BODY_PAINT_RADIUS, y - BODY_PAINT_RADIUS, width + BODY_PAINT_RADIUS * 2, height + BODY_PAINT_RADIUS * 2);
  if (node.kind === "hub") {
    envelope.point(x + width / 2, y + height / 2, 5 + BODY_PAINT_RADIUS);
    return envelope.bounds();
  }
  const badges = node.timing ? getTimingBadgeLines(node) : EMPTY_ITEMS;
  if (!busAdapter) {
    // Ports/simple boxes do not constrain their label with SVG textLength.
    if (simple || node.kind === "wiring") {
      const labelX = port ? x + (width + (inputPort ? -7 : 7)) / 2 : x + width / 2;
      const labelY = port && badges.length ? y + height / 2 - 2 : simple ? y + height / 2 + 4 : y + 42;
      envelope.text(getLeafDisplayName(node.label), labelX, labelY, 11, "middle");
    }
    if (node.kind === "wiring") {
      const caption = getNetlistWiringCaption(node);
      envelope.text(caption.text, x + width / 2, caption.y, caption.fontSize, "middle");
    } else if (!simple && !operator) {
      const text = captions || getNetlistCellCaptions(node);
      if (!conventional) {
        const compact = height < 48, single = compact && height < 20;
        const fontSize = compact ? single ? Math.min(9, height * 0.6) : Math.min(11, height / 4) : 12;
        envelope.text(text.rectangle, x + width / 2, y + (single ? height * 0.68 : compact ? height / 3 : 22), fontSize,
          "middle", getNetlistCaptionTextLength(text.rectangle, width - 18));
        if (!single) {
          const label = getLeafDisplayName(node.label);
          envelope.text(label, x + width / 2, y + (compact ? height * 2 / 3 : 42), compact ? fontSize : 11,
            "middle", getNetlistCaptionTextLength(label, width - 18));
        }
      }
      if (conventional || !knownMode && resolvePositionedNetlistNodeSymbol(node, "conventional").shape === "gate") {
        const triangle = node.gateKind === "buf" || node.gateKind === "inv";
        envelope.text(text.conventional, x + width * (triangle ? 0.34 : 0.5), y + height / 2 + 4, 12,
          "middle", getNetlistCaptionTextLength(text.conventional, width * (triangle ? 0.48 : 0.7)));
      }
    }
    if (node.metadataText && !simple && !operator && !conventional && height >= 48) {
      const value = String(node.metadataText);
      envelope.text(value.length <= 34 ? value : value.slice(0, 31) + "...", x + width / 2, y + height - 6, 8, "middle");
    }
  }
  const pins = node.ports || EMPTY_ITEMS;
  const horizontalFont = Math.min(9, height / 2), verticalFont = Math.min(9, height / 6);
  const available = Math.max(1, width / 2 - 12);
  const topPortCount = operator?.shape === "trapezoid" ? pins.filter(pin => pin.side === "top").length : 0;
  for (const pin of pins) {
    if (operator) {
      const metric = getNetlistPinPresentation(node, pin, { operatorShape: operator.shape,
        portLabels: operator.pinLabels, pinDecorations: operator.pinDecorations, topPortCount });
      envelope.point(metric.markerX, metric.markerY, metric.markerRadius + 0.7);
      // Leads start at the physical anchor; their targets lie inside the body
      // or on the segment from that anchor to the body.
      envelope.point(metric.px, metric.py, 0.7);
      if (operator.shape === "circle" || operator.shape === "triangle" && metric.isOutput || operator.shape === "gate") continue;
      if (metric.clock) {
        const { inward, clockOffset: offset, scale, px, py } = metric;
        const acrossX = -inward.y * 5 * scale, acrossY = inward.x * 5 * scale;
        envelope.point(Math.round((px + inward.x * offset + acrossX) * 10) / 10,
          Math.round((py + inward.y * offset + acrossY) * 10) / 10, 0.7);
        envelope.point(Math.round((px + inward.x * offset - acrossX) * 10) / 10,
          Math.round((py + inward.y * offset - acrossY) * 10) / 10, 0.7);
        envelope.point(Math.round((px + inward.x * (offset + 8 * scale)) * 10) / 10,
          Math.round((py + inward.y * (offset + 8 * scale)) * 10) / 10, 0.7);
      }
      envelope.text(metric.visibleLabel, metric.labelX, metric.labelY, metric.fontSize, metric.anchor, metric.textLength);
      continue;
    }
    const px = x + pin.x, py = y + pin.y;
    envelope.point(px, py, busAdapter ? 4 : 3.1);
    if (pin.direction === "output" && node.outputBubble === true) envelope.point(px + 5, py, 5.7);
    if (simple || busAdapter || conventional) continue;
    const side = pin.side || (pin.direction === "output" ? "right" : "left");
    const vertical = side === "top" || side === "bottom";
    const font = vertical ? verticalFont : horizontalFont;
    const text = getPortDisplayLabel(pin);
    // A fitted pin name has an explicit textLength. Unfitted wide glyphs may
    // use a full em rather than the layout's 5.5px average-character estimate.
    const textWidth = Math.min(text.length * font, available * Math.max(1, font / 5.5));
    envelope.text(text, vertical ? px : side === "right" ? px - 6 : px + 6,
      side === "top" ? Math.min(y + height - 2, py + font + 4)
        : side === "bottom" ? Math.max(y + font, py - 4) : py + font / 3,
      font, vertical ? "middle" : side === "right" ? "end" : "start", textWidth);
  }
  if (operator) {
    const badge = getTimingBadgeLayout(node, badges);
    for (const label of getOperatorPresentationLabels(operator, node, badge)) {
      const a = label.attributes;
      const nominal = a.class.includes("operator-notation") ? 19 : a.class.startsWith("gate-kind") ? 12
        : a.class.startsWith("node-label") ? 11 : 8;
      const fontSize = a.style ? Number(a.style.match(/font-size:\s*([\d.]+)px/)?.[1] ?? nominal) : nominal;
      envelope.text(label.value, a.x, a.y, fontSize, a["text-anchor"], a.textLength);
      if (a["dominant-baseline"] === "central") {
        envelope.text(label.value, a.x, a.y + fontSize, fontSize, a["text-anchor"], a.textLength);
      }
    }
  }
  if (port && badges.length) {
    envelope.text(badges[0], x + (width + (inputPort ? -7 : 7)) / 2, y + height / 2 + 8, 9, "middle");
  } else if (badges.length) {
    const position = node.timing?.badgePosition || "bottom-right";
    const left = position.endsWith("left"), bottom = position.startsWith("bottom");
    // All badge baselines lie within the body; reserve the full nominal font
    // and halo at both body edges to cover compact and multi-line variants.
    let longest = "", maximumLength = 0;
    for (const line of badges) {
      const length = String(line ?? "").length;
      if (length > maximumLength) { longest = line; maximumLength = length; }
    }
    envelope.text(longest, left ? x + 6 : x + width - 6, bottom ? y + height : y, 9, left ? "start" : "end");
  }
  if (busAdapter) {
    // Tap labels start above their pin. Rail and lead/junction strokes can
    // extend past the measured node when an absolute override is restored.
    const split = node.gateKind === "split";
    const inset = Math.min(BUS_ADAPTER_RAIL_INSET, width / 2);
    const railX = Math.round((split ? x + inset : x + width - inset) * 10) / 10;
    const byPin = new Map();
    for (const pin of pins) byPin.set(pin.pin, pin);
    const common = byPin.get(busAdapter.commonPin);
    envelope.point(railX, common ? Math.round((y + common.y) * 10) / 10 : NaN, 4);
    for (const tap of busAdapter.taps || []) {
      const pin = byPin.get(tap.pin);
      if (!pin) continue;
      const tapY = Math.round((y + pin.y) * 10) / 10;
      envelope.point(railX, tapY, 4);
      if (split && tap.rangeLabel) {
        const available = Math.max(1, width - inset - 5);
        const length = String(tap.rangeLabel).length;
        envelope.text(tap.rangeLabel, Math.round((railX + 3) * 10) / 10, Math.round((tapY - 5) * 10) / 10, 9, "start",
          length * 5.5 > available ? Math.round(available * 10) / 10 : length * 9);
      }
    }
  }
  return envelope.bounds();
}

// A sufficient containment proof, independent of world origin and array order.
// Every exception takes the complete metrics path above, including narrow/shallow
// boxes, long names, operator symbols, top/bottom pins, bubbles and timing.
function getContainedCellBounds(node, captions, conventional) {
  if (!captions || node.kind !== "cell" || node.timing || node.busAdapter || node.operatorInfo || node.outputBubble ||
      !Number.isFinite(node.x) || !Number.isFinite(node.y) || !Number.isFinite(node.width) || !Number.isFinite(node.height) ||
      node.width < 24 || node.height < 48) return null;
  const { x, y, width, height } = node;
  const radius = BODY_PAINT_RADIUS;
  if (!Number.isFinite(x - radius) || !Number.isFinite(y - radius) ||
      !Number.isFinite(x + width + radius) || !Number.isFinite(y + height + radius)) return null;
  if ((!conventional && (getLeafDisplayName(node.label).length * 11 > width + radius * 2 - 4 ||
      captions.rectangle.length * 12 > width * 0.48 ||
      node.metadataText && Math.min(String(node.metadataText).length, 34) * 8 > width + radius * 2 - 4)) ||
      captions.conventional.length * 12 > width * 0.48) return null;
  for (const pin of node.ports || EMPTY_ITEMS) {
    const side = pin.side || (pin.direction === "output" ? "right" : "left");
    if ((side !== "left" && side !== "right") || pin.x !== (side === "left" ? 0 : width) || !Number.isFinite(pin.y)) return null;
    if (conventional ? pin.y < 0 || pin.y > height
      : pin.y + 9 / 3 - (9 * 1.3 + 2) < -radius || pin.y + 9 / 3 + (9 * 0.4 + 2) > height + radius) return null;
  }
  return { x: x - radius, y: y - radius, width: width + radius * 2, height: height + radius * 2 };
}
