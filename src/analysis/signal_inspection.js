import { getPinConnectionStructure } from "../netlist/connection_resolver.js";
import { describePinConnection } from "../netlist/expression_graph.js";
import { makeSignalLiteral } from "../netlist/signal_literal.js";
import { formatConnectionRange } from "./signal_connection_summaries.js";

function validWidth(width) {
  return Number.isSafeInteger(width) && width > 0 ? width : null;
}

function rangedName(name, left, right) {
  if (!name || !Number.isSafeInteger(left) || !Number.isSafeInteger(right)) return name;
  return `${name}${name.startsWith("\\") ? " " : ""}${formatConnectionRange(left, right)}`;
}

export function portSignal(name, range) {
  return range?.width > 1 ? { name: rangedName(name, range.msb, range.lsb), width: range.width } : null;
}

// Each descriptor in Bits can carry the full actualWidth. Only the resolved
// endpoints represent distinct slots, including compact repeated segments.
function endpointWidth(endpoints) {
  let total = 0;
  for (const endpoint of endpoints || []) {
    if (endpoint.unresolved || !validWidth(endpoint.width)) return null;
    let width = endpoint.width;
    for (const repeat of endpoint.connectionRepetitions || []) width *= repeat.count;
    total += width;
  }
  return validWidth(total);
}

// Simple instance pins can omit the endpoint array when their resolved
// name is unchanged. Read only validated structural references in that case.
function referenceWidth(reference, scalar) {
  if (reference?.kind === "literal") return makeSignalLiteral(reference.text).width;
  if (reference?.kind !== "reference") return null;
  if (reference.literal) return makeSignalLiteral(reference.name).width;
  const selector = reference.selector;
  if (selector?.kind === "bit") return 1;
  if (selector?.kind === "range") return intervalWidth(selector);
  return scalar && !selector ? 1 : null;
}

export function inspectPinSignals(graph, node, endpoints) {
  const pins = node.ref?.pins;
  if (!pins?.length) return [];
  const facts = graph?.signalConnections;
  const descriptors = new Map();
  for (const port of node.portDescriptors || []) descriptors.set(port.rawPin || port.pin, port);
  const ports = new Map((node.operatorInfo?.ports || []).map(port => [port.name, port]));
  const signals = pins.map(pin => {
    const port = ports.get(pin.pin), descriptor = descriptors.get(pin.pin);
    const pinName = pin.pinDisplayName || pin.pin;
    const direction = descriptor?.direction || port?.direction ||
      node.pinDirections?.[pinName]?.direction || node.pinDirections?.[pin.pin]?.direction;
    const syntax = getPinConnectionStructure(pin);
    const root = syntax?.kind === "reference" && !syntax.selector && !syntax.literal ? syntax.rootName : null;
    const id = root && Object.hasOwn(facts?.signalIds || {}, root) ? facts.signalIds[root] : null;
    const range = id && Object.hasOwn(facts.signalRanges || {}, id) ? facts.signalRanges[id] : null;
    const slots = endpoints.get(pin.pin);
    const result = node.operatorInfo?.origin === "expression" && direction === "output";
    // The graph omits its signal index in modules without ranged declarations
    // or compound connections, including cells driven only by sized literals.
    const scalar = id || (!facts && root && descriptor?.rawPin);
    // An expression evaluates its operands in context. Their connected
    // signals retain their own widths, even for one-bit comparisons.
    const width = validWidth(range?.width) ?? endpointWidth(slots) ??
      validWidth(result ? port?.evaluationWidth : descriptor?.actualWidth ?? port?.actualWidth) ??
      (!slots && !descriptor?.connectionIssue ? validWidth(descriptor?.busWidth) ?? referenceWidth(syntax, scalar) : null);
    let name = describePinConnection(pin);
    if (range) name = rangedName(name, range.msb, range.lsb);
    const source = node.operatorInfo?.source;
    if (result && source?.directAssignment && source.target) {
      const target = source.resultTarget;
      name = target?.width > 1 ? rangedName(target.rootDisplayName || target.rootName, target.left, target.right)
        : portSignal(source.target, source.targetRange)?.name || source.target;
    }
    return { pin: pinName, rawPin: pin.pin, direction, name, width };
  });
  return signals.some(signal => signal.width > 1) ? signals : [];
}

export function inspectWireSignal(edges, nodes) {
  const edge = edges[0];
  if (!edge) return null;
  const span = edge.signalSpan;
  let width = validWidth(edge.busWidth ?? span?.width);
  const source = nodes.get(edge.source);
  if (!width && source?.kind === "constant" && source.ref?.name === edge.net) {
    width = validWidth(source.ref.literalSequence?.width ?? makeSignalLiteral(source.ref.name).width);
  }
  if (!width || edges.some(item => (item.busWidth ?? item.signalSpan?.width ?? width) !== width)) return null;
  const root = span?.rootDisplayName || (edge.net === span?.signalId && !edge.busWidth && edge.label) || span?.rootName;
  const name = span && width > 1 ? rangedName(root, span.left, span.right) : null;
  return { name: name || edge.label || edge.net, width };
}

function intervalWidth({ left, right }) {
  return Number.isSafeInteger(left) && Number.isSafeInteger(right) ? validWidth(Math.abs(right - left) + 1) : null;
}

export function inspectSelectedRange(name, range) {
  const width = intervalWidth(range);
  return width ? { name, width } : null;
}
