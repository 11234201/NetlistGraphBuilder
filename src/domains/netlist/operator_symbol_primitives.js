import { getLeafDisplayName } from "../../layout/nodeGeometry.js";
import { svgElement, svgText } from "../../render/svg_scene_renderer.js";
import { resolvePositionedNetlistNodeSymbol } from "./netlist_symbol_strategy.js";
import { conventionalGateOutline, createConventionalGateShape } from "./conventional_gate_shape.js";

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
  const presentation = getOperatorSymbolPresentation({ node, operatorInfo, gateSymbolMode, symbolPolicy });
  if (!presentation) return null;
  const { family, shape, conventional, gateKind, ports } = presentation;
  const outline = shape === "gate" ? Object.freeze(conventionalGateOutline(node, gateKind)) : null;
  return Object.freeze({ ...presentation, presentation, outline,
    body: outline ? createConventionalGateShape(outline) : createBody(node, family, shape, conventional, ports),
    captions: Object.freeze(presentation.captions.map(createOperatorLabelPrimitive)),
    labels: Object.freeze(presentation.labels.map(createOperatorLabelPrimitive)) });
}

// Text/terminal descriptors are shared by SVG construction and the committed
// paint-envelope pass. Reading these metrics never creates a lazy SVG body.
export function getOperatorSymbolPresentation({ node, operatorInfo = node?.operatorInfo, gateSymbolMode = "rectangle", symbolPolicy } = {}) {
  if (!node || !operatorInfo) return null;
  const { family, shape, gateKind, notation, selectSide, geometryUnverified } = symbolPolicy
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
  const pinLabels = family === "DFF" && status !== "mismatch" ? getDffPinLabels(ports, operatorInfo.properties) : null;
  const pinDecorations = status !== "mismatch" ? getPinDecorations(family, ports, operatorInfo.properties) : null;
  const resetSummary = family === "DFF" ? describeResetSummary(operatorInfo.properties) : "";
  const baseCaption = node.hasExplicitTitle ? node.title
    : statusLabel && !pinLabels ? operatorInfo.originalType || node.subtitle || symbol : symbol;
  const caption = baseCaption + (statusLabel && !pinLabels ? ` · ${statusLabel}` : "");
  const compact = shape === "circle";
  const gate = shape === "gate";
  const trapezoid = shape === "trapezoid";
  const triangle = shape === "triangle";
  const reduction = shape === "reduction";
  const shallowStorage = pinLabels && node.height < 48;
  const captionX = node.x + node.width * (triangle ? 0.34 : reduction ? 0.35 : 0.5);
  const captionY = node.y + (triangle ? node.height * 0.47 : shallowStorage ? node.height * 0.25 : compact ? node.height / 2 : trapezoid || reduction ? node.height / 2 - 4 : 20);
  const captionWidth = triangle ? node.width * 0.48 : reduction || trapezoid ? node.width * 0.55 : node.width - 18;
  const captions = gate ? [text("gate-kind", caption, node.x + node.width / 2, node.y + node.height / 2 + 4,
    node.width * 0.7)] : compact ? [compactCaption(node, caption, captionX, captionY)]
    : [text("gate-kind", caption, captionX, captionY, captionWidth, "middle", shallowStorage || triangle && node.height < 64
      ? { style: `font-size: ${round(node.height / (triangle ? 7 : 6))}px` } : {})];
  const expression = operatorInfo.origin === "expression" && !["DFF", "LATCH"].includes(family);
  if (!compact && !gate && (!expression || node.hasExplicitLabel) && node.label) {
    const labelY = triangle ? node.y + node.height * 0.65 : shallowStorage ? node.y + node.height * 0.5 : reduction || trapezoid ? captionY + 15
      : node.y + (pinLabels ? node.height * 0.62 : Math.min(37, node.height * 0.63));
    captions.push(text("node-label", getLeafDisplayName(node.label), captionX, labelY,
      pinLabels ? node.width * 0.5 : captionWidth, "middle", shallowStorage ? { style: `font-size: ${round(node.height / 7)}px` } : {}));
  }
  const widthLabelY = node.y + node.height - 6 - (trapezoid ? muxSlopeInset(node.height) : 0);
  const labels = compact || gate || pinLabels || expression ? [] : [
    ...(widthLabel ? [text(triangle ? "node-meta operator-width-summary" : "node-meta", triangle
      ? `${width(ports.find(port => port.direction === "output")?.formalWidth ?? ports.find(port => port.direction === "output")?.actualWidth)}-bit`
      : widthLabel, node.x + node.width * (triangle ? 0.17 : 0.5),
      triangle ? node.y + node.height * 0.82 : widthLabelY, triangle ? node.width * 0.3 : node.width - 18)] : []),
    ...controlLabels.filter(label => (!selectSide || label.role !== "select") && (!triangle || label.role !== "enable")).map(label => label.primitive)
  ];
  if (resetSummary && pinLabels) labels.push(text("node-meta operator-reset-summary", resetSummary,
    node.x + node.width / 2, node.y + (shallowStorage ? node.height * 0.8 : node.height - 7), node.width - 24,
    "middle", shallowStorage ? { style: `font-size: ${round(node.height / 8)}px` } : {}));
  const accessibleLabel = [family, statusLabel || "verified interface", node.subtitle,
    node.hasExplicitTitle && node.title,
    boundedText(node.label),
    pinLabels && boundedText(operatorInfo.originalType), widthLabel, resetSummary,
    ...controlLabels.map(label => label.text)].filter(Boolean).join("; ");
  return Object.freeze({ family, status, statusLabel, shape, conventional, gateKind, ports, symbol, widthLabel, accessibleLabel, pinLabels, pinDecorations,
    captions: Object.freeze(captions), labels: Object.freeze(labels) });
}

export function createOperatorLabelPrimitive(label) {
  return svgElement("text", label.attributes, [svgText(label.value)]);
}

// Timing reflow consumes the same rounded badge/label coordinates as SVG.
// Descriptors retain the exact style precision used by the existing renderer.
export function getOperatorPresentationLabels(operator, node, timingBadge) {
  const labels = [...operator.captions, ...operator.labels];
  const badgePosition = node.timing?.badgePosition || "bottom-right";
  if (!timingBadge) return labels;
  if (operator.pinLabels && badgePosition.startsWith("top")) {
    const rows = labels.filter(label => ["gate-kind", "node-label", "node-meta operator-reset-summary"].includes(label.attributes.class));
    const badgeBottom = timingBadge.y + timingBadge.lines.reduce((sum, _line, index) => sum + (index ? timingBadge.linePitch : 0), 0);
    const pitch = Math.min(14, Math.max(0.1, (node.y + node.height - 2 - badgeBottom) / (rows.length + 1)));
    return labels.map(label => {
      const index = rows.indexOf(label);
      if (index < 0) return label;
      const baseline = Math.min(node.y + node.height - 1, Math.max(label.attributes.y, badgeBottom + (index + 1) * pitch));
      const nominal = label.attributes.class === "gate-kind" ? 12 : label.attributes.class === "node-label" ? 11 : 8;
      const font = Math.min(nominal, pitch - 2 > 0 ? pitch - 2 : pitch * 0.72);
      return { ...label, attributes: { ...label.attributes, y: round(baseline), ...(font < nominal ? { style: `font-size: ${round(font)}px` } : {}) } };
    });
  }
  if (!badgePosition.startsWith("bottom")) return labels;
  if (operator.pinLabels) {
    const metadata = labels.filter(label => ["node-label", "node-meta operator-reset-summary"].includes(label.attributes.class));
    const titleBaseline = operator.captions[0].attributes.y;
    const clearance = Math.min(12, node.height / 8);
    const available = timingBadge.y - titleBaseline - clearance;
    const pitch = Math.min(14, Math.max(0.5, available / (metadata.length + 1)));
    return labels.map(label => {
      const index = metadata.indexOf(label);
      if (index < 0) return label;
      const baseline = Math.min(label.attributes.y, timingBadge.y - clearance - (metadata.length - index - 1) * pitch);
      const fontSize = Math.min(label.attributes.class === "node-label" ? 11 : 8, Math.max(0.3, pitch * 0.72));
      return { ...label, attributes: { ...label.attributes, y: round(baseline), style: `font-size: ${round(fontSize)}px` } };
    });
  }
  const baselineAboveBadge = node.y + node.height - 12 * (timingBadge.lines.length + 1);
  return labels.map(label => {
    const widthSummary = label.attributes.class === "node-meta" && label.value === operator.widthLabel ||
      label.attributes.class === "node-meta operator-width-summary";
    return !widthSummary ? label : { ...label, attributes: { ...label.attributes,
      y: round(Math.min(label.attributes.y, baselineAboveBadge)) } };
  });
}

function compactCaption(node, value, x, y) {
  const diameter = Math.min(node.width, node.height);
  const fontSize = Math.min(compactNotationFontSize, diameter / 2);
  const glyphWidth = fontSize * (node.hasExplicitTitle ? 1 : 0.63);
  const attributes = { "dominant-baseline": "central",
    ...(fontSize < compactNotationFontSize ? { style: `font-size: ${fontSize}px` } : {}) };
  return text("gate-kind operator-notation", value, x, y, diameter - 8, "middle", attributes, glyphWidth);
}

function getDffPinLabels(ports, properties) {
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
    name: role === "reset" && ["async", "sync"].includes(readProperty(properties, "resetKind"))
      ? readProperty(properties, "resetKind") === "async" ? "ARST" : "SRST" : dffRoleLabels.get(role),
    width: port.formalWidth ?? port.actualWidth
  }]));
}

function readProperty(properties, name) {
  const property = properties?.[name];
  return property && typeof property.source === "string" && property.source ? property.value : null;
}

function describeResetSummary(properties) {
  const kind = readProperty(properties, "resetKind"), value = readProperty(properties, "resetValue");
  if (!["async", "sync"].includes(kind) || !(typeof value === "string" || Number.isSafeInteger(value))) return "";
  const context = readProperty(properties, "resetValueContext");
  const conversion = context?.conversions?.find(item => item.stage === "connection" && item.kind !== "identity");
  const suffix = conversion && Number.isSafeInteger(context.connectionWidth)
    ? ` → ${context.connectionWidth}-bit (${boundedText(conversion.kind)})` : "";
  return `${kind === "async" ? "ARST" : "SRST"}=${boundedText(value)}${suffix}`;
}

function getPinDecorations(family, ports, properties) {
  if (!["DFF", "LATCH", "TRIBUF"].includes(family)) return null;
  const result = new Map();
  const roleCounts = new Map();
  for (const port of ports) if (port.roleSource && port.direction === "input") roleCounts.set(port.role, (roleCounts.get(port.role) || 0) + 1);
  for (const port of ports) {
    if (!port.roleSource) continue;
    if (port.direction === "input" && roleCounts.get(port.role) !== 1) continue;
    const clock = family === "DFF" && port.role === "clock" && port.direction === "input" &&
      ["rising", "falling"].includes(readProperty(properties, "clockEdge"));
    const low = port.direction === "input" && (clock && readProperty(properties, "clockEdge") === "falling" ||
      ["reset", "set", "enable"].includes(port.role) && readProperty(properties, `${port.role}Polarity`) === "active-low") ||
      port.direction === "output" && port.role === "inverted-result";
    if (clock || low) result.set(port.name, { clock, low });
  }
  return result;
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
  if (shape === "trapezoid" || shape === "reduction" || shape === "triangle") {
    const reduction = shape === "reduction" || shape === "triangle";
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
      const targetX = reduction && port.side === "right"
        ? width * (1 - Math.min(1, Math.abs(port.y - height / 2) / (height / 2))) : port.x;
      const y = reduction && port.side === "right" ? port.y : targetY;
      return y === port.y && targetX === port.x ? [] : [portLead(node, port, { x: targetX, y })];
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
  return { value: content, attributes: { class: className, x: round(x), y: round(y), "text-anchor": anchor,
    ...(content.length * glyphWidth > space
      ? { textLength: round(space), lengthAdjust: "spacingAndGlyphs" } : {}), ...attributes } };
}
function width(value) { return Number.isSafeInteger(value) && value > 0 ? String(value) : "?"; }
function polarity(value) { return value === "active-high" ? "high" : value === "active-low" ? "low" : ""; }
function boundedText(value) { const result = String(value ?? ""); return result.length > OPERATOR_SYMBOL_LIMITS.text ? result.slice(0, OPERATOR_SYMBOL_LIMITS.text - 1) + "…" : result; }
function round(value) { return Math.round(value * 10) / 10; }
