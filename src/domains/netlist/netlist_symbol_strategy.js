import { getOperatorDisplaySymbol, SUPPORTED_OPERATOR_FAMILIES } from "../../infer/operator_profiles.js";
import { DEFAULT_CELL_PIN_PITCH, getPortDisplayLabel, measureNode } from "../../layout/nodeGeometry.js";
import { normalizeNetlistPresentationPolicy } from "./netlist_presentation_policy.js";

const conventionalGates = new Set(["and", "nand", "or", "nor", "xor", "xnor", "buf", "inv"]);
const authoritativeSources = new Set(["module-definition", "user-config", "library", "builtin"]);
const compactOperators = new Set(["ADD", "SUB", "MUL", "DIV", "MOD", "POW", "LT", "LE", "GT", "GE", "EQ", "NE", "EQX", "NEX",
  "SHL", "SHR", "SSHL", "SSHR"]);
const compactVectorBitwise = new Set(["AND", "OR", "XOR", "XNOR", "NOT"]);
const scalarRtlGates = new Map([["AND", "and"], ["OR", "or"], ["XOR", "xor"],
  ["LOGIC_AND", "and"], ["LOGIC_OR", "or"]]);
const operatorFamilies = new Set(SUPPORTED_OPERATOR_FAMILIES);
const compactPortPitch = 16;
const minimumCircleSize = 46;
const unorderedPort = Number.MAX_SAFE_INTEGER;
const symbolGeometryVersion = "netlist-symbols.v3";
const modeSensitivity = new WeakMap();

export function resolveNetlistNodeSymbol(node, mode = "rectangle", info = node.operatorInfo) {
  const conventional = mode === "conventional";
  const conventionalGate = conventional && conventionalGates.has(node.gateKind);
  if (node.hasExplicitGateKind || node.gateKind === "module" || !operatorFamilies.has(info?.family) ||
      info.applicable === false || info.recognized === false) {
    return { shape: conventionalGate ? "gate" : "rectangle" };
  }
  const family = info.family;
  const verified = info.interfaceStatus === "verified" && info.widthStatus !== "conflict";
  const resolvedGeometry = verified && info.widthStatus !== "unknown";
  const provenance = info.provenance || (info.origin === "expression" ? "rtl" : undefined);
  const premapped = provenance === "gtech" || provenance === "premapped";
  const mux = family === "MUX" && resolvedGeometry && ["gate", "rtl", "gtech", "premapped"].includes(provenance);
  const selector = family === "SELECTOR" && resolvedGeometry && premapped;
  const selectSide = mux || selector ? (premapped || conventional ? "top" : "left") : null;
  if (selectSide) {
    const shape = selectSide === "top" ? "trapezoid" : "rectangle";
    return { shape, family, selectSide, modeSensitive: !premapped,
      notation: provenance === "rtl" ? info.symbol : family };
  }
  if (family === "TRIBUF" && resolvedGeometry && info.ports?.some(port => port.role === "enable" && port.roleSource && port.direction === "input")) {
    const enable = node.portDescriptors?.find(port => port.role === "enable" && port.direction === "input");
    return { shape: conventional ? "triangle" : "rectangle", family, notation: "TRIBUF", modeSensitive: true,
      enableSide: conventional ? enable?.side === "bottom" ? "bottom" : "top" : "left" };
  }
  if ((family !== "MUX" && (authoritativeSources.has(info.semanticSource) || authoritativeSources.has(node.inferenceSource))) ||
      (conventionalGates.has(node.gateKind) && node.cellClass !== "operator" && provenance !== "rtl")) {
    return { shape: conventionalGate ? "gate" : "rectangle" };
  }
  if (conventional && provenance === "rtl" && resolvedGeometry && scalarRtlGates.has(family) &&
      !node.hasExplicitTitle && !node.hasExplicitLabel &&
      operatorResultWidth(info) === 1 && info.ports?.length &&
      info.ports.every(port => (port.actualWidth ?? port.formalWidth) === 1)) {
    return { shape: "gate", family, gateKind: scalarRtlGates.get(family), notation: info.symbol || getOperatorDisplaySymbol(family) };
  }
  const compact = (premapped || provenance === "rtl") && (compactOperators.has(family) ||
    (compactVectorBitwise.has(family) && operatorResultWidth(info) > 1));
  if (resolvedGeometry && compact) {
    // Explicit Adjust captions keep the measured rectangle instead of being
    // hidden or squeezed into the compact circle.
    return { shape: node.hasExplicitTitle || node.hasExplicitLabel ? "rectangle" : "circle",
      family, notation: getOperatorDisplaySymbol(family) };
  }
  const reduction = family.startsWith("REDUCE_");
  const shape = verified && conventional && reduction ? "reduction" : "rectangle";
  const geometryUnverified = !resolvedGeometry && (family === "MUX" || family === "SELECTOR" || (premapped && compact));
  return { shape, family, geometryUnverified, notation: (reduction ? null : info.symbol) || getOperatorDisplaySymbol(family) };
}

function operatorResultWidth(info) {
  const result = info.ports?.find(port => port.role === "result");
  return info.evaluationWidth ?? result?.formalWidth ?? result?.actualWidth;
}

// Confirmed MUX and three-state control terminals can change geometry when
// Gate symbols changes. Graph and source/config identity are keyed separately.
export function getNetlistSymbolGeometryKey(graph, presentationPolicy) {
  const { gateSymbolMode } = normalizeNetlistPresentationPolicy(presentationPolicy);
  const nodes = graph?.nodes;
  if (!Array.isArray(nodes)) return symbolGeometryVersion;
  let cached = modeSensitivity.get(nodes);
  if (cached?.length !== nodes.length) {
    const variable = nodes.some(node => resolveNetlistNodeSymbol(node).modeSensitive && node.portDescriptors?.some(
      node.operatorInfo?.family === "TRIBUF" ? isEnableInput : isSelectInput));
    cached = { length: nodes.length, variable };
    modeSensitivity.set(nodes, cached);
  }
  return cached.variable ? `${symbolGeometryVersion}/${gateSymbolMode}` : symbolGeometryVersion;
}

export function prepareNetlistSymbolGeometry(node, mode, cellPinPitch = DEFAULT_CELL_PIN_PITCH) {
  if (!node.operatorInfo) return null;
  const symbol = resolveNetlistNodeSymbol(node, mode);
  if (symbol.shape === "circle") {
    const ports = node.portDescriptors || [];
    const left = ports.filter(port => port.direction !== "output").length;
    const right = ports.length - left;
    const size = Math.max(minimumCircleSize, compactPortPitch * (Math.max(left, right) + 1));
    return { node, size: { width: size, height: size }, cellPinPitch: compactPortPitch };
  }
  const controlSide = symbol.selectSide || symbol.enableSide;
  const isControl = symbol.enableSide ? isEnableInput : isSelectInput;
  if (!controlSide || !node.portDescriptors?.some(isControl)) return null;
  const formalOrder = new Map(node.operatorInfo.ports?.map(port => [port.name, port.order]));
  const portDescriptors = node.portDescriptors.map(port => isControl(port) && port.side !== controlSide
    ? { ...port, side: controlSide } : port).sort((a, b) => {
    const rawA = a.rawPin ?? a.pin, rawB = b.rawPin ?? b.pin;
    return (formalOrder.get(rawA) ?? unorderedPort) - (formalOrder.get(rawB) ?? unorderedPort) ||
      (rawA < rawB ? -1 : rawA > rawB ? 1 : 0);
  });
  const measured = { ...node, portDescriptors };
  const size = measureNode(measured, cellPinPitch);
  if (controlSide === "top" || controlSide === "bottom") {
    const selects = portDescriptors.filter(isControl);
    // Fit each top annotation into its own slot. Above this budget SVG
    // text fitting still keeps long names within the available slot.
    const labelWidth = selects.reduce((maximum, port) => Math.max(maximum,
      getPortDisplayLabel(port).length * 5.5 + 14), 0);
    size.width = Math.max(size.width, Math.min(256, labelWidth * (selects.length + 1)));
  }
  return { node: measured, size, cellPinPitch };
}

function isSelectInput(port) {
  return port.direction === "input" && port.role === "select";
}
function isEnableInput(port) { return port.direction === "input" && port.role === "enable"; }

export function resolvePositionedNetlistNodeSymbol(node, mode, info) {
  const symbol = resolveNetlistNodeSymbol(node, mode, info);
  if (symbol.enableSide && Array.isArray(node.ports)) {
    const enables = node.ports.filter(isEnableInput);
    return { ...symbol, shape: enables.length && enables.every(port => ["top", "bottom"].includes(port.side)) ? "triangle" : "rectangle" };
  }
  if (!symbol.selectSide || !Array.isArray(node.ports)) return symbol;
  // The committed measured anchors determine the drawn shape. During
  // a pending workspace transition the old graph may still be mounted.
  const selects = node.ports.filter(isSelectInput);
  const shape = selects.length && selects.every(port => port.side === "top") ? "trapezoid" : "rectangle";
  return { ...symbol, shape };
}
