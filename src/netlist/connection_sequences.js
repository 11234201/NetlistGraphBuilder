import { makeSignalLiteral } from "./signal_literal.js";
import {
  concatSignalSequences,
  querySignalSequence,
  repeatSignalSequence,
  resizeSignalSequence,
  sliceSignalSequence
} from "./signal_sequence.js";

// Scope provides declaration and constant facts for the current occurrence.
// The syntax AST and declarations remain source records.
export function resolveConnectionSequence(expression, scope = {}) {
  const maximumDepth = 128;
  const maximumNodes = 100000;
  let nodeCount = 0;
  const opaque = (node, reason) => ({
    kind: "opaque", width: null, reason, span: node?.span, syntaxKind: node?.kind
  });
  return read(expression, 0);

  function read(node, depth) {
    if (!node) return { kind: "empty", width: 0 };
    if (++nodeCount > maximumNodes || depth > maximumDepth) return opaque(node, "sequence-structure-budget");
    if (node.kind === "reference") return reference(node, node.selector, node.span);
    if (node.kind === "literal") return makeSignalLiteral(node.text, node.span);
    if (node.kind === "select" && node.value?.kind === "reference") return reference(node.value, node.selector, node.span);
    if (node.kind === "group") return read(node.value, depth + 1);
    if (node.kind === "concat") {
      const items = [];
      for (const item of node.items) {
        const sequence = read(item, depth + 1);
        if (sequence.width === null) return opaque(item, sequence.reason || "unknown-concat-width");
        items.push(sequence);
      }
      return concatSignalSequences(items, node.span);
    }
    if (node.kind === "repeat") {
      const count = integer(node.count);
      if (!Number.isSafeInteger(count) || count < 1) return opaque(node.count, "invalid-repeat-count");
      const sequence = repeatSignalSequence(read(node.item, depth + 1), count, node.span);
      return sequence.width === null ? opaque(node, "unknown-repeat-width") : sequence;
    }
    if (node.kind === "cast") {
      const value = read(node.value, depth + 1);
      return { ...value, signed: node.signed, span: node.span };
    }
    return opaque(node, "unsupported-connection-expression");
  }

  function integer(value) {
    return Number.isSafeInteger(value) ? value : scope.evaluateConstant?.(value) ?? null;
  }

  function reference(node, selector, span) {
    if (node.literal) return makeSignalLiteral(node.name, span);
    const namedConstant = !selector && scope.getNamedLogicLiteral?.(node);
    if (namedConstant) return namedConstant;
    const rootName = node.rootName || node.name;
    const declaration = scope.findDeclaration?.(rootName);
    if (!declaration && scope.isParameter?.(rootName)) {
      const unavailable = (reason) => ({ ...opaque(node, reason), rootName });
      const parameter = scope.resolveParameter?.(rootName);
      if (parameter && parameter.status !== "known") return unavailable("unknown-parameter-value");
      const value = parameter ? parameter.value : integer(node);
      if (value === null) return unavailable("unknown-parameter-value");
      const literal = parameter ? parameterLiteral(parameter, span) : makeSignalLiteral(value, span);
      if (!selector) return literal;
      const range = parameter?.range || { msb: literal.width - 1, lsb: 0 };
      const bounds = readSelector(selector, range);
      if (!bounds) return unavailable("unknown-vector-selection");
      const [left, right] = bounds, width = Math.abs(left - right) + 1;
      if (!containsRange(range, left, right, width)) return unavailable("invalid-vector-selection");
      return selectParameterLiteral(literal, Math.abs(right - range.lsb), width, span);
    }
    const range = declaration?.range;
    if (!selector && !range && declaration?.rangeExpression) return opaque(node, "unknown-packing-range");
    const scalar = !selector && !range;
    const bounds = selector ? readSelector(selector, range) : [range?.msb ?? 0, range?.lsb ?? 0];
    if (!bounds) return opaque(node, "unknown-vector-selection");
    const [left, right] = bounds;
    const width = Math.abs(left - right) + 1;
    if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right) || !Number.isSafeInteger(width)) return opaque(node, "unsafe-vector-range");
    if (selector && range && !containsRange(range, left, right, width)) return opaque(node, "invalid-vector-selection");
    return {
      kind: "reference", rootName, signalId: scope.signalKey?.(rootName) ?? rootName, name: node.name || rootName,
      rootDisplayName: node.rootDisplayName || declaration?.displayName || rootName,
      displayName: node.displayName || declaration?.displayName || rootName,
      span, selector, left, right, width, scalar, step: left <= right ? 1 : -1,
      signed: !selector && declaration?.signed === true,
      escapedRoot: Boolean(node.escapedRoot || declaration?.escaped)
    };
  }

  function readSelector(selector, range) {
    if (selector.kind === "bit") {
      const index = integer(selector.index);
      return Number.isSafeInteger(index) ? [index, index] : null;
    }
    if (selector.kind === "range") {
      const left = integer(selector.left), right = integer(selector.right);
      return Number.isSafeInteger(left) && Number.isSafeInteger(right) ? [left, right] : null;
    }
    if (selector.kind !== "indexed-range") return null;
    const start = integer(selector.start), width = integer(selector.width);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(width) || width < 1) return null;
    const end = start + (width - 1) * (selector.direction === "+:" ? 1 : -1);
    if (!Number.isSafeInteger(end)) return null;
    return range?.msb < range?.lsb ? [Math.min(start, end), Math.max(start, end)]
      : [Math.max(start, end), Math.min(start, end)];
  }
}

function parameterLiteral({ value, width, signed }, span) {
  const literal = makeSignalLiteral(`${width}'${signed ? "s" : ""}d${Math.abs(value)}`, span);
  if (value >= 0) return literal;
  // Keep the finite low bits plus a sign fill; a very wide negative parameter
  // must not allocate a digit for each declared bit.
  const encodedWidth = Math.min(width, Math.abs(value).toString(2).length + 1);
  const name = "-" + literal.name;
  return { ...literal, name, displayName: name,
    digits: BigInt.asUintN(encodedWidth, BigInt(value)).toString(2), fillBit: "1" };
}

function selectParameterLiteral(literal, fromRight, width, span) {
  // Parameter literals store only their finite binary digits plus a fill bit.
  // Drop the low digits without expanding a potentially huge selected range.
  const end = Math.max(0, literal.digits.length - fromRight);
  const name = `(${literal.name})[${fromRight + width - 1}:${fromRight}]`;
  return { ...literal, name, displayName: name, span, width, signed: false,
    declaredWidth: width, digits: literal.digits.slice(0, end), extensionBit: "0" };
}

function containsRange(range, left, right, width) {
  const lo = Math.min(range.msb, range.lsb), hi = Math.max(range.msb, range.lsb);
  return Math.min(left, right) >= lo && Math.max(left, right) <= hi && (width === 1 ||
    (range.msb < range.lsb) === (left < right));
}

export function isWritableSignalSequence(sequence) {
  if (sequence.kind === "reference") return true;
  return sequence.kind === "concat" && sequence.items.length > 0 && sequence.items.every(isWritableSignalSequence);
}

// Pair intervals by their positions. The number of pairs is at most the sum
// of both sequences' run counts, regardless of vector width.
export function mapSignalAssignment(lhs, rhs, maximumSegments = 4096) {
  if (lhs.reason || rhs.reason) return { connections: [], issue: lhs.reason || rhs.reason };
  const resized = resizeSignalSequence(rhs, lhs.width);
  if (!resized || lhs.width === 0) return { connections: [], issue: "unresolved-assign-width" };
  // Positions start at the left of each sequence, after expression sizing.
  // A discarded prefix still belongs to the source read. Added leading bits
  // have no corresponding position, except for copies of the sign bit.
  const discardedPrefix = Math.max(0, rhs.width - lhs.width);
  const extensionWidth = Math.max(0, lhs.width - rhs.width);
  if (maximumSegments > 0 && resized === rhs && lhs.kind === "reference" && rhs.kind === "reference") {
    return { connections: [{ lhs, rhs, width: lhs.width, position: 0, sourcePosition: 0,
      sourceWidth: rhs.width, discardedPrefix }], resized, discardedPrefix, extensionWidth, issue: null };
  }
  const left = querySignalSequence(lhs, { maximumSegments });
  const right = querySignalSequence(resized, { maximumSegments });
  const issue = left.issue || right.issue;
  if (issue) return { connections: [], issue };
  const connections = [];
  let targetIndex = 0, sourceIndex = 0, position = 0;
  while (targetIndex < left.runs.length && sourceIndex < right.runs.length) {
    if (connections.length >= maximumSegments) return { connections: [], issue: "sequence-segment-budget" };
    const target = left.runs[targetIndex], source = right.runs[sourceIndex];
    const targetEnd = target.sequencePosition + target.segment.width;
    const sourceEnd = source.sequencePosition + source.segment.width;
    const end = Math.min(targetEnd, sourceEnd), width = end - position;
    const output = sliceSignalSequence(target.segment, position - target.sequencePosition, width);
    if (output?.kind !== "reference") return { connections: [], issue: "invalid-assign-target" };
    const extension = position < extensionWidth ? (rhs.signed ? "sign" : "fill") : null;
    const sourcePosition = extension ? (extension === "sign" ? 0 : null) : position + discardedPrefix - extensionWidth;
    const repeated = !extension && (source.repeated || source.segment.kind === "repeat");
    connections.push({ position, width, sourcePosition, sourceWidth: rhs.width, discardedPrefix,
      ...(extension && { extension }), ...(repeated && { repeated }), lhs: output,
      rhs: sliceSignalSequence(source.segment, position - source.sequencePosition, width) });
    if (targetEnd === end) targetIndex++;
    if (sourceEnd === end) sourceIndex++;
    position = end;
  }
  return { connections, resized, discardedPrefix, extensionWidth, issue: position === lhs.width ? null : "partial-assign-width" };
}
