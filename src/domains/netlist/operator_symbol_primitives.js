import { getLeafDisplayName } from "../../layout/nodeGeometry.js";
import { svgElement, svgText } from "../../render/svg_scene_renderer.js";
import { resolvePositionedNetlistNodeSymbol } from "./netlist_symbol_strategy.js";

const controls = new Set(["clock", "enable", "reset", "set", "select", "shift"]);
const multiOutput = new Set(["FA", "HA", "ADDC", "TADD"]);
const compactNotationFontSize = 19;
const dffRoleLabels = new Map([
  ["data", "D"], ["clock", "CLK"], ["reset", "RST"], ["set", "SET"], ["enable", "EN"],
  ["result", "Q"], ["inverted-result", "QN"]
]);
export const OPERATOR_SYMBOL_LIMITS = Object.freeze({ ports: 256, summaryPorts: 4, text: 160 });

/**
 * The body and captions use the positioned graph's committed terminal geometry.
 * The caller draws the corresponding physical pin markers and timing badges.
 */
export function createOperatorSymbolPrimitives({ node, operatorInfo = node?.operatorInfo, gateSymbolMode = "rectangle", symbolPolicy } = {}) {
  if (!node || !operatorInfo) return null;
  const { family, shape, notation, selectSide, geometryUnverified } = symbolPolicy
    ?? resolvePositionedNetlistNodeSymbol(node, gateSymbolMode, operatorInfo);
  if (!family) return null;
  if (![node.x, node.y, node.width, node.height].every(Number.isFinite) || !(node.width > 0) || !(node.height > 0)) {
    throw Object.assign(new TypeError("Operator symbol requires finite positioned bounds"), {
      code: "operator-symbol-invalid-geometry", diagnostic: { nodeId: node.id, ...(node.ref?.span ? { span: { ...node.ref.span } } : {}) }
    });
  }
  const conventional = gateSymbolMode === "conventional";
  const ports = Array.isArray(operatorInfo.ports) ? operatorInfo.ports.slice(0, OPERATOR_SYMBOL_LIMITS.ports) : [];
  const status = operatorInfo.interfaceStatus === "mismatch" || operatorInfo.widthStatus === "conflict" ? "mismatch"
    : operatorInfo.interfaceStatus === "verified" && !geometryUnverified &&
      (operatorInfo.ports?.length || 0) <= OPERATOR_SYMBOL_LIMITS.ports ? "verified" : "unknown";
  const statusLabel = status === "verified" ? "" : status === "mismatch" ? "interface mismatch" : "unverified";
  const symbol = boundedText(notation);
  const widthLabel = describeWidths(operatorInfo, ports);
  const controlLabels = describePortRoles(node, operatorInfo, ports);
  const pinLabels = family === "DFF" && status !== "mismatch" ? getDffPinLabels(ports) : null;
  const baseCaption = node.hasExplicitTitle ? node.title
    : statusLabel && !pinLabels ? operatorInfo.originalType || node.subtitle || symbol : symbol;
  const caption = baseCaption + (statusLabel && !pinLabels ? ` · ${statusLabel}` : "");
  const compact = shape === "circle";
  const trapezoid = shape === "trapezoid";
  const reduction = shape === "reduction";
  const captionX = node.x + node.width * (reduction ? 0.35 : 0.5);
  const captionY = node.y + (compact ? node.height / 2 : trapezoid || reduction ? node.height / 2 - 4 : 20);
  const captionWidth = reduction || trapezoid ? node.width * 0.55 : node.width - 18;
  const captions = compact ? [compactCaption(node, caption, captionX, captionY)]
    : [text("gate-kind", caption, captionX, captionY, captionWidth)];
  if (!compact && node.label) {
    const labelY = reduction || trapezoid ? captionY + 15
      : node.y + (pinLabels ? node.height * 0.62 : Math.min(37, node.height * 0.63));
    captions.push(text("node-label", getLeafDisplayName(node.label), captionX, labelY,
      pinLabels ? node.width * 0.5 : captionWidth));
  }
  const widthLabelY = node.y + node.height - 6 - (trapezoid ? muxSlopeInset(node.height) : 0);
  const labels = compact || pinLabels ? [] : [
    ...(widthLabel ? [text("node-meta", widthLabel, node.x + node.width / 2, widthLabelY, node.width - 18)] : []),
    ...controlLabels.filter(label => !selectSide || label.role !== "select").map(label => label.primitive)
  ];
  const accessibleLabel = [family, statusLabel || "verified interface", node.subtitle,
    node.hasExplicitTitle && node.title,
    boundedText(node.label),
    pinLabels && boundedText(operatorInfo.originalType), widthLabel,
    ...controlLabels.map(label => label.text)].filter(Boolean).join("; ");
  return Object.freeze({ family, status, statusLabel, shape, conventional, symbol, widthLabel, accessibleLabel, pinLabels,
    body: createBody(node, family, shape, conventional, ports), captions: Object.freeze(captions), labels: Object.freeze(labels) });
}

function compactCaption(node, value, x, y) {
  const diameter = Math.min(node.width, node.height);
  const fontSize = Math.min(compactNotationFontSize, diameter / 2);
  const glyphWidth = fontSize * (node.hasExplicitTitle ? 1 : 0.63);
  const attributes = { "dominant-baseline": "central",
    ...(fontSize < compactNotationFontSize ? { style: `font-size: ${fontSize}px` } : {}) };
  return text("gate-kind operator-notation", value, x, y, diameter - 8, "middle", attributes, glyphWidth);
}

function getDffPinLabels(ports) {
  const byRole = new Map();
  for (const port of ports) {
    const { role, roleSource, direction } = port;
    if (!roleSource || !dffRoleLabels.has(role)) continue;
    const expectedDirection = role === "result" || role === "inverted-result" ? "output" : "input";
    if (direction === expectedDirection) byRole.set(role, byRole.has(role) ? null : port);
  }
  // The D, CLK and Q roles identify the symbol even if the edge or reset
  // properties still lack evidence. Leave ambiguous role names on the pins.
  if (!["data", "clock", "result"].every(role => byRole.get(role))) return null;
  return new Map([...byRole].filter(([, port]) => port).map(([role, port]) => [port.name, {
    name: dffRoleLabels.get(role), width: port.formalWidth ?? port.actualWidth
  }]));
}

function muxSlopeInset(height) { return Math.min(height / 5, 18); }

function createBody(node, family, shape, conventional, ports) {
  const { x, y, width, height } = node;
  const rect = svgElement("rect", { class: "node-shape", x: round(x), y: round(y), width: round(width), height: round(height),
    ...(conventional && family !== "MUX" && family !== "SELECTOR" ? { rx: 7 } : {}) });
  if (shape === "circle") {
    const center = { x: width / 2, y: height / 2 };
    const radius = Math.min(width, height) / 2;
    const circle = svgElement("circle", { class: "node-shape", cx: round(x + center.x), cy: round(y + center.y),
      r: round(radius) });
    const leads = (node.ports || []).map(port => {
      const dx = port.x - center.x, dy = port.y - center.y;
      const distance = Math.hypot(dx, dy);
      if (distance <= radius) return null;
      const scale = radius / distance;
      return portLead(node, port, { x: center.x + dx * scale, y: center.y + dy * scale });
    }).filter(Boolean);
    return svgElement("g", {}, [circle, ...leads]);
  }
  if (shape === "trapezoid" || shape === "reduction") {
    const reduction = shape === "reduction";
    const inset = reduction ? height / 2 : muxSlopeInset(height);
    const points = reduction
      ? `${round(x)},${round(y)} ${round(x + width)},${round(y + height / 2)} ${round(x)},${round(y + height)}`
      : `${round(x)},${round(y)} ${round(x + width)},${round(y + inset)} ${round(x + width)},${round(y + height - inset)} ${round(x)},${round(y + height)}`;
    const leads = (node.ports || []).flatMap(port => {
      if (![port.x, port.y].every(Number.isFinite)) return [];
      const ratio = Math.max(0, Math.min(1, port.x / width));
      const targetY = port.side === "top" ? inset * ratio
        : port.side === "bottom" ? height - inset * ratio
          : port.side === "right" ? Math.max(inset, Math.min(height - inset, port.y)) : port.y;
      return targetY === port.y ? [] : [portLead(node, port, { x: port.x, y: targetY })];
    });
    return svgElement("g", {}, [svgElement("polygon", { class: "node-shape", points }), ...leads]);
  }
  if (!conventional) return rect;
  if (family === "DFF" || family === "LATCH") {
    // The header distinguishes storage without inventing edge polarity,
    // reset priority or waveforms. Those remain explicit evidence labels.
    return svgElement("g", {}, [rect, svgElement("line", { class: "gate-extra-shape", x1: round(x), y1: round(y + Math.min(28, height / 3)),
      x2: round(x + width), y2: round(y + Math.min(28, height / 3)) })]);
  }
  if (multiOutput.has(family) && ports.filter(port => port.direction === "output").length > 1) {
    return svgElement("g", {}, [rect, svgElement("line", { class: "gate-extra-shape", x1: round(x + width * 0.66), y1: round(y + 8),
      x2: round(x + width * 0.66), y2: round(y + height - 8) })]);
  }
  return rect;
}

function portLead(node, port, target) {
  return svgElement("line", { class: "gate-port-lead", x1: round(node.x + port.x), y1: round(node.y + port.y),
    x2: round(node.x + target.x), y2: round(node.y + target.y) });
}

function describeWidths(info, ports) {
  if (["selfWidth", "evaluationWidth", "connectionWidth"].some(name => Object.hasOwn(info, name))) {
    return `self ${width(info.selfWidth)} · eval ${width(info.evaluationWidth)} · out ${width(info.connectionWidth)}`;
  }
  const data = ports.filter(port => !controls.has(port.role));
  const parts = data.slice(0, OPERATOR_SYMBOL_LIMITS.summaryPorts).map(port => {
    const actual = width(port.actualWidth), formal = width(port.formalWidth);
    const name = boundedText(port.displayName || port.name);
    if (formal === "?") return `${name} actual ${actual}`;
    if (actual === "?") return `${name} formal ${formal}`;
    if (actual === formal) return `${name}:${formal}`;
    if (port.direction === "input") return `${name}:${actual}→${formal}`;
    if (port.direction === "output") return `${name}:${formal}→${actual}`;
    return `${name} actual ${actual}, formal ${formal}`;
  });
  if (data.length > OPERATOR_SYMBOL_LIMITS.summaryPorts) parts.push(`+${data.length - OPERATOR_SYMBOL_LIMITS.summaryPorts} ports`);
  return parts.join(" · ");
}

function describePortRoles(node, info, ports) {
  const physical = new Map((node.ports || []).slice(0, OPERATOR_SYMBOL_LIMITS.ports).map(port => [String(port.rawPin || port.pin), port]));
  const labels = [];
  for (const port of ports) {
    if (!controls.has(port.role) && !["sum", "carry", "carry-in", "inverted-result"].includes(port.role)) continue;
    const position = physical.get(String(port.name));
    if (!position || ![position.x, position.y].every(Number.isFinite)) continue;
    const roleLabel = describeControl(port.role, info.properties);
    const label = `${roleLabel} [${width(port.formalWidth ?? port.actualWidth ?? port.evaluationWidth)}]`;
    const vertical = position.side === "top" || position.side === "bottom";
    const output = position.side === "right";
    const x = node.x + position.x + (vertical ? 0 : output ? -6 : 6);
    const y = node.y + position.y + (position.side === "bottom" ? -17 : position.side === "top" ? 23 : 14);
    labels.push({ role: port.role, text: `${boundedText(port.displayName || port.name)} ${label}`,
      primitive: text("node-meta", label, x, y, node.width / 2 - 12, vertical ? "middle" : output ? "end" : "start") });
  }
  return labels;
}

function describeControl(role, properties) {
  const read = name => {
    const evidence = properties?.[name];
    if (!evidence || typeof evidence.source !== "string" || !evidence.source) return null;
    const value = evidence.value;
    if (name === "clockEdge") return ["rising", "falling"].includes(value) ? value : null;
    if (name === "resetKind") return ["sync", "async"].includes(value) ? value : null;
    if (name === "resetValue") return typeof value === "string" || Number.isSafeInteger(value) ? value : null;
    if (name === "selectEncoding") return ["binary", "one-hot", "priority"].includes(value) ? value : null;
    return ["active-high", "active-low"].includes(value) ? value : null;
  };
  if (role === "clock") return read("clockEdge") === "rising" ? "clock ↑" : read("clockEdge") === "falling" ? "clock ↓" : "clock ?";
  if (role === "reset") return [read("resetKind"), "reset", polarity(read("resetPolarity")),
    read("resetValue") !== null ? "=" + boundedText(read("resetValue")) : ""].filter(Boolean).join(" ");
  if (role === "set" || role === "enable") return [role, polarity(read(role + "Polarity")) || "?"].join(" ");
  if (role === "select") return ["select", read("selectEncoding")].filter(Boolean).join(" ");
  return role.replaceAll("-", " ");
}

function text(className, value, x, y, available, anchor = "middle", attributes = {},
  glyphWidth = className.startsWith("gate-kind") ? 8 : 5.5) {
  const content = boundedText(value), space = Math.max(1, available);
  return svgElement("text", { class: className, x: round(x), y: round(y), "text-anchor": anchor,
    ...(content.length * glyphWidth > space
      ? { textLength: round(space), lengthAdjust: "spacingAndGlyphs" } : {}), ...attributes }, [svgText(content)]);
}
function width(value) { return Number.isSafeInteger(value) && value > 0 ? String(value) : "?"; }
function polarity(value) { return value === "active-high" ? "high" : value === "active-low" ? "low" : ""; }
function boundedText(value) { const result = String(value ?? ""); return result.length > OPERATOR_SYMBOL_LIMITS.text ? result.slice(0, OPERATOR_SYMBOL_LIMITS.text - 1) + "…" : result; }
function round(value) { return Math.round(value * 10) / 10; }
