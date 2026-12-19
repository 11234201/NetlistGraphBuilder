import { getPinConnectionStructure } from "../../netlist/connection_resolver.js";
import { connectionKey } from "../../netlist/connection_key.js";

const own = (table, key) => table && Object.hasOwn(table, key) ? table[key] : undefined;

export function busRange(span) {
  if (!span?.signalId || !Number.isSafeInteger(span.left) || !Number.isSafeInteger(span.right)) return null;
  return { signalId: span.signalId, left: span.left, right: span.right };
}

export function sliceBusSpan(span, position, width) {
  if (!span || !Number.isSafeInteger(position) || position < 0 || !Number.isSafeInteger(width) ||
      width < 1 || position + width > span.width || Math.abs(span.left - span.right) + 1 !== span.width) return null;
  const step = Math.sign(span.right - span.left);
  const left = span.left + step * position;
  return { ...span, left, right: left + step * (width - 1), width };
}

// An expression pin is wired to a generated net. Only the exact folded
// assignment of the root can give it a declaration in the caller's scope.
// A slice of a resized result, an inner operator or a concatenated LHS
// cannot establish the identity of the complete result.
export function createResultSpanReader(graph) {
  const facts = graph.signalConnections;
  let targets;
  return (node, span, position, width) => {
    const source = node?.operatorInfo?.source;
    const target = source?.resultTarget;
    if (!span || !target || !graph.aliases?.length || !facts?.aliases) return span;
    if (!targets) {
      targets = new Map();
      const candidates = new Map();
      for (const pair of facts.aliases) {
        if (!pair.assignmentId || !own(facts.declarations, pair.rhs?.signalId)?.expressionResult) continue;
        candidates.set(pair.assignmentId, candidates.has(pair.assignmentId) ? null : pair);
      }
      const folded = new Map();
      for (const pair of graph.aliases) {
        if (!candidates.get(pair?.assignmentId) || !pair.lhsRange || !pair.rhsRange || pair.equivalent === false) continue;
        if (!folded.has(pair.assignmentId)) folded.set(pair.assignmentId, []);
        folded.get(pair.assignmentId).push(pair);
      }
      for (const [assignmentId, parts] of folded) {
        const pair = candidates.get(assignmentId);
        if (!coversResult(pair, parts)) continue;
        const id = pair.rhs.signalId;
        targets.set(id, targets.has(id) ? null : pair);
      }
    }
    const pair = targets.get(span.signalId);
    const signalId = own(facts.signalIds, target.rootName);
    if (!pair || !signalId || pair.lhs.signalId !== signalId ||
        pair.lhs.left !== target.left || pair.lhs.right !== target.right ||
        pair.rhs.left !== target.width - 1 || pair.rhs.right !== 0 ||
        span.left !== target.width - 1 - position || span.right !== span.left - width + 1) return span;
    return sliceBusSpan({ ...target, signalId }, position, width) || span;
  };
}

function coversResult({ lhs, rhs }, parts) {
  let position = 0;
  for (const part of parts.sort((a, b) => a.position - b.position)) {
    const width = Math.abs(part.rhsRange.right - part.rhsRange.left) + 1;
    if (part.position !== position || part.sourcePosition !== position ||
        !matches(lhs, part.lhsRange, position, width) || !matches(rhs, part.rhsRange, position, width)) return false;
    position += width;
  }
  return position === Math.abs(lhs.right - lhs.left) + 1 && position === Math.abs(rhs.right - rhs.left) + 1;

  function matches(whole, range, start, width) {
    const step = Math.sign(whole.right - whole.left);
    return whole.signalId === range.signalId && range.left === whole.left + step * start &&
      range.right === range.left + step * (width - 1);
  }
}

function portSpan(node, facts, width) {
  const ref = node.ref, name = ref?.parentName || ref?.name;
  const signalId = own(facts?.signalIds, name);
  if (!signalId) return null;
  const range = own(facts.signalRanges, signalId);
  const rootDisplayName = ref.rootDisplayName || ref.displayName || name;
  if (width === 1 && Number.isSafeInteger(ref.bitIndex)) {
    return { signalId, rootName: name, rootDisplayName, left: ref.bitIndex, right: ref.bitIndex, width };
  }
  if (range?.width !== width) return null;
  return { signalId, rootName: name, rootDisplayName, left: range.msb, right: range.lsb, width };
}

// Read the *actual* connection. A formal pin with the same width, or a
// group of neighboring taps with similar labels, is not a declaration.
export function createInputSpanReader(graph) {
  const facts = graph.signalConnections;
  let loads;
  return (node, pin, width, fallback) => {
    if (node?.kind === "output") {
      const port = portSpan(node, facts, width);
      if (port) return port;
      const name = node.ref?.parentName || node.ref?.name;
      return fallback && own(facts?.signalIds, name) === fallback.signalId ? fallback : null;
    }
    if (!node?.ref?.pins) return fallback;
    const descriptor = node.portDescriptors?.find(port => port.pin === pin);
    const raw = descriptor?.rawPin || pin;
    const actual = node.ref.pins.find(item => item.pin === raw);
    const connection = actual && getPinConnectionStructure(actual);
    if (!connection) return fallback;
    if (connection.kind !== "reference" || connection.literal) return null;
    const name = connection.rootName || connection.name;
    const signalId = own(facts?.signalIds, name);
    if (!signalId) return null;
    if (!loads) {
      loads = new Map();
      for (const record of facts.loads || []) {
        if (record.endpoint?.kind !== "cell") continue;
        const key = connectionKey(record.endpoint.nodeId, record.endpoint.rawPin);
        loads.set(key, loads.has(key) ? null : record);
      }
    }
    const record = loads.get(connectionKey(node.id, raw));
    if (!record || record.signalId !== signalId || record.endpoint.repeat || record.endpoint.unverified) return null;
    const rootDisplayName = connection.rootDisplayName || name;
    const span = { signalId, rootName: name, rootDisplayName, left: record.left, right: record.right,
      width: record.endpoint.width };
    const position = width === span.width ? 0 : node.pinEndpoints?.find(e => e.pin === pin)?.sequenceIndex;
    return sliceBusSpan(span, position, width);
  };
}
