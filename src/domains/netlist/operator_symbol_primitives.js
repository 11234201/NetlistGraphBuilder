import { SUPPORTED_OPERATOR_FAMILIES } from "../../infer/operator_profiles.js";
import { getLeafDisplayName } from "../../layout/nodeGeometry.js";
import { svgElement, svgText } from "../../render/svg_scene_renderer.js";

const families = new Set(SUPPORTED_OPERATOR_FAMILIES);
const legacyGates = new Set(["and", "nand", "or", "nor", "xor", "xnor", "buf", "inv"]);
const authoritativeSources = new Set(["module-definition", "user-config", "library", "builtin"]);
const controls = new Set(["clock", "enable", "reset", "set", "select", "shift"]);
const multiOutput = new Set(["FA", "HA", "ADDC", "TADD"]);
const symbols = Object.freeze({ ADD: "+", SUB: "−", MUL: "×", DIV: "÷", MOD: "%", POW: "**", NEG: "−", POS: "+",
  AND: "&", OR: "|", XOR: "^", XNOR: "~^", NOT: "~", LOGIC_AND: "&&", LOGIC_OR: "||", LOGIC_NOT: "!",
  LT: "<", LE: "≤", GT: ">", GE: "≥", EQ: "==", NE: "!=", EQX: "===", NEX: "!==",
  SHL: "<<", SHR: ">>", SSHL: "<<<", SSHR: ">>>", MUX: "?:" });
const reductions = Object.freeze({ REDUCE_AND: "&", REDUCE_OR: "|", REDUCE_XOR: "^", REDUCE_XNOR: "~^", REDUCE_NAND: "~&", REDUCE_NOR: "~|", REDUCE_BOOL: "bool" });
export const OPERATOR_SYMBOL_LIMITS = Object.freeze({ ports: 256, summaryPorts: 4, text: 160 });

/**
 * Optional domain presentation, after authoritative cell semantics have won.
 * The caller draws its existing physical port markers and Timing decorations.
 * Returned body/captions/labels contain only neutral SVG Scene primitives;
 * geometry, port coordinates, source models and operatorInfo are never changed.
 * Missing family evidence returns null so the caller retains its black box.
 */
export function createOperatorSymbolPrimitives({ node, operatorInfo, gateSymbolMode = "rectangle" } = {}) {
  const family = typeof operatorInfo?.family === "string" ? operatorInfo.family.toUpperCase() : null;
  if (!node || !families.has(family) || operatorInfo.applicable === false || operatorInfo.recognized === false) return null;
  if (authoritativeSources.has(operatorInfo.semanticSource) || authoritativeSources.has(node.inferenceSource) || node.gateKind === "module") return null;
  if (node.kind === "cell" && node.cellClass !== "operator" && operatorInfo.origin !== "expression" && legacyGates.has(node.gateKind)) return null;
  if (![node.x, node.y, node.width, node.height].every(Number.isFinite) || !(node.width > 0) || !(node.height > 0)) {
    throw Object.assign(new TypeError("Operator symbol requires finite positioned bounds"), {
      code: "operator-symbol-invalid-geometry", diagnostic: { nodeId: node.id, ...(node.ref?.span ? { span: { ...node.ref.span } } : {}) }
    });
  }
  const conventional = gateSymbolMode === "conventional";
  const ports = Array.isArray(operatorInfo.ports) ? operatorInfo.ports.slice(0, OPERATOR_SYMBOL_LIMITS.ports) : [];
  const status = operatorInfo.interfaceStatus === "mismatch" || operatorInfo.widthStatus === "conflict" ? "mismatch"
    : operatorInfo.interfaceStatus === "verified" && (operatorInfo.ports?.length || 0) <= OPERATOR_SYMBOL_LIMITS.ports ? "verified" : "unknown";
  const statusLabel = status === "verified" ? "" : status === "mismatch" ? "interface mismatch" : "unverified";
  const symbol = reductions[family] ? `reduce ${reductions[family]}`
    : boundedText(operatorInfo.symbol || symbols[family] || family);
  const widthLabel = describeWidths(operatorInfo, ports);
  const controlLabels = describePortRoles(node, operatorInfo, ports);
  const caption = symbol + (statusLabel ? ` · ${statusLabel}` : "");
  const reductionShape = conventional && family.startsWith("REDUCE_");
  const captionX = node.x + node.width * (reductionShape ? 0.35 : 0.5);
  const captionY = node.y + (reductionShape ? node.height / 2 - 4 : 20);
  const captionWidth = reductionShape ? node.width * 0.55 : node.width - 18;
  const captions = [text("gate-kind", caption, captionX, captionY, captionWidth)];
  if (node.label) captions.push(text("node-label", getLeafDisplayName(node.label), captionX,
    reductionShape ? captionY + 15 : node.y + Math.min(37, node.height * 0.63), captionWidth));
  const widthLabelY = widthSummaryBaseline(node, conventional && family === "MUX", controlLabels);
  const labels = [...(widthLabel ? [text("node-meta", widthLabel, node.x + node.width / 2, widthLabelY, node.width - 18)] : []),
    ...controlLabels.map(label => label.primitive)];
  const accessibleLabel = [family, statusLabel || "verified interface", boundedText(node.label), widthLabel,
    ...controlLabels.map(label => label.text)].filter(Boolean).join("; ");
  return Object.freeze({ family, status, statusLabel, conventional, symbol, widthLabel, accessibleLabel,
    body: createBody(node, family, conventional, ports), captions: Object.freeze(captions), labels: Object.freeze(labels) });
}

function muxSlopeInset(height) { return Math.min(height / 5, 18); }

function widthSummaryBaseline(node, trapezoid, controlLabels) {
  const bottomBaseline = node.y + node.height - 6;
  if (!trapezoid) return bottomBaseline;
  const insideBaseline = bottomBaseline - muxSlopeInset(node.height);
  // Keep the text above the shallow end of the sloped edge. If the
  // select annotation occupies that row, leave room for its pin label too.
  return controlLabels.reduce((baseline, { primitive }) => {
    const controlBaseline = primitive.attributes.y;
    return Math.abs(controlBaseline - insideBaseline) < 11
      ? Math.min(baseline, controlBaseline - 18) : baseline;
  }, insideBaseline);
}

function createBody(node, family, conventional, ports) {
  const { x, y, width, height } = node;
  const rect = svgElement("rect", { class: "node-shape", x: round(x), y: round(y), width: round(width), height: round(height),
    ...(conventional ? { rx: 7 } : {}) });
  if (!conventional) return rect;
  if (family === "MUX" || family.startsWith("REDUCE_")) {
    const reduction = family.startsWith("REDUCE_");
    const inset = reduction ? height / 2 : muxSlopeInset(height);
    const points = reduction
      ? `${round(x)},${round(y)} ${round(x + width)},${round(y + height / 2)} ${round(x)},${round(y + height)}`
      : `${round(x)},${round(y)} ${round(x + width)},${round(y + inset)} ${round(x + width)},${round(y + height - inset)} ${round(x)},${round(y + height)}`;
    const leads = (node.ports || []).slice(0, OPERATOR_SYMBOL_LIMITS.ports).flatMap(port => {
      if (![port.x, port.y].every(Number.isFinite)) return [];
      const ratio = Math.max(0, Math.min(1, port.x / width));
      const targetY = port.side === "top" ? inset * ratio
        : port.side === "bottom" ? height - inset * ratio
          : port.side === "right" ? Math.max(inset, Math.min(height - inset, port.y)) : port.y;
      return targetY === port.y ? [] : [svgElement("line", { class: "gate-port-lead", x1: round(x + port.x), y1: round(y + port.y),
        x2: round(x + port.x), y2: round(y + targetY) })];
    });
    return svgElement("g", {}, [svgElement("polygon", { class: "node-shape", points }), ...leads]);
  }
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
    const label = `${roleLabel} [${width(port.formalWidth ?? port.actualWidth)}]`;
    const vertical = position.side === "top" || position.side === "bottom";
    const output = position.side === "right";
    const x = node.x + position.x + (vertical ? 0 : output ? -6 : 6);
    const y = node.y + position.y + (position.side === "bottom" ? -17 : position.side === "top" ? 23 : 14);
    labels.push({ text: `${boundedText(port.displayName || port.name)} ${label}`,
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

function text(className, value, x, y, available, anchor = "middle") {
  const content = boundedText(value), space = Math.max(1, available);
  return svgElement("text", { class: className, x: round(x), y: round(y), "text-anchor": anchor,
    ...(content.length * (className === "gate-kind" ? 8 : 5.5) > space ? { textLength: round(space), lengthAdjust: "spacingAndGlyphs" } : {}) }, [svgText(content)]);
}
function width(value) { return Number.isSafeInteger(value) && value > 0 ? String(value) : "?"; }
function polarity(value) { return value === "active-high" ? "high" : value === "active-low" ? "low" : ""; }
function boundedText(value) { const result = String(value ?? ""); return result.length > OPERATOR_SYMBOL_LIMITS.text ? result.slice(0, OPERATOR_SYMBOL_LIMITS.text - 1) + "…" : result; }
function round(value) { return Math.round(value * 10) / 10; }
