import { LIBERTY_LIMITS } from "../contracts/liberty.js";
import { mapSignalAssignment, resolveConnectionSequence } from "./connection_sequences.js";
import { createParameterEnvironment } from "./parameter_environment.js";
import { makeSignalLiteral, readSignalLiteralBit } from "./signal_literal.js";
import { concatSignalSequences, querySignalSequence } from "./signal_sequence.js";
import { compactSignalDisplayKey } from "./compact_signal_display.js";
import { connectionKey } from "./connection_key.js";

export const MAX_CONNECTION_VECTOR_WIDTH = 65536;
export const DEFAULT_MAXIMUM_MATERIALIZED_BITS = 4096;
export const MAXIMUM_COMPACT_CONNECTION_SEGMENTS = 4096;
const namedLogicConstants = new Map([["LOGICAL_0", "1'b0"], ["LOGICAL_1", "1'b1"]]);

// This decoder is the compatibility boundary for old, hand-built IR. New
// parser references carry rootName/selector and never need name reparsing.
export function getStructuralReference(reference) {
  if (!reference) return null;
  if (typeof reference === "string") reference = { name: reference };
  if (reference.kind && reference.kind !== "reference") return reference;
  const name = String(reference.name || reference.rootName || "");
  const displayName = reference.displayName || name;
  if (reference.literal) return { ...reference, kind: "reference", name, displayName };
  if (typeof reference.rootName === "string") return { ...reference, kind: "reference", name, displayName };
  const escapedRoot = reference.escaped ?? displayName.startsWith("\\");
  const match = !escapedRoot && name.match(/^(.*)\[(-?\d+)(?::(-?\d+))?\]$/);
  return { ...reference, kind: "reference", name, displayName,
    rootName: match ? match[1] : name,
    rootDisplayName: match ? match[1] : displayName,
    escapedRoot: Boolean(escapedRoot),
    ...(match ? { selector: match[3] === undefined
      ? { kind: "bit", index: Number(match[2]) }
      : { kind: "range", left: Number(match[2]), right: Number(match[3]) } } : {}) };
}

export function getPinConnectionStructure(pin) {
  if (pin.connection) return pin.connection;
  if (pin.reference) return pin.reference;
  return pin.net ? getStructuralReference({ name: pin.net, displayName: pin.netDisplayName || pin.net,
    ...(pin.escaped !== undefined ? { escaped: pin.escaped } : {}),
    ...(pin.netKind === "literal" ? { literal: true } : {}) }) : null;
}

export function getConnectionSourceReferences(connection, result = [], depth = 0) {
  if (!connection || depth > 128) return result;
  if (connection.kind === "reference" || !connection.kind && connection.name) {
    result.push(getStructuralReference(connection));
  } else if (connection.kind === "literal") {
    result.push(getStructuralReference({ name: connection.text, literal: true, span: connection.span }));
  } else if (connection.kind === "concat") {
    for (const item of connection.items || []) getConnectionSourceReferences(item, result, depth + 1);
  } else if (connection.kind === "repeat") {
    getConnectionSourceReferences(connection.item, result, depth + 1);
  } else if (["select", "group", "cast"].includes(connection.kind)) {
    getConnectionSourceReferences(connection.value, result, depth + 1);
  }
  return result;
}

// All module requests reserve their detail budget in topology-key order before
// any consumer asks for endpoints. Query/statement order cannot decide which
// wide connection is materialized. Source declarations remain compact.
export function createModuleConnectionResolver(module, options = {}) {
  const requestedLimit = Number(options.maximumMaterializedBits ?? DEFAULT_MAXIMUM_MATERIALIZED_BITS);
  const maximumMaterializedBits = Number.isFinite(requestedLimit)
    ? Math.max(0, Math.min(DEFAULT_MAXIMUM_MATERIALIZED_BITS, Math.trunc(requestedLimit)))
    : DEFAULT_MAXIMUM_MATERIALIZED_BITS;
  const declarations = new Map();
  const parameterEnvironment = options.parameterEnvironment || createParameterEnvironment(module.parameters,
    options.parameterOverrides, { moduleName: module.name, overrideEnvironment: options.parentParameterEnvironment });
  const parameterNames = new Set((module.parameters || []).map(({ name }) => name));
  for (const declaration of [...(module.nets || []), ...(module.ports || [])]) {
    if (declaration.declaredKind === "literal") continue;
    const previous = declarations.get(declaration.name);
    if (!previous || declaration.range || declaration.rangeExpression || previous.declaredKind === "implicit") {
      declarations.set(declaration.name, declaration);
    }
  }
  for (const [name, declaration] of declarations) {
    if (!declaration.range && declaration.rangeExpression) {
      const { range } = parameterEnvironment.resolveRange(declaration.rangeExpression);
      if (range) declarations.set(name, { ...declaration, range });
    }
  }
  const assignTargets = new Set();
  if (options.useLogicalConstants) for (const assign of [...(module.assigns || []), ...(module.unsupportedAssigns || [])]) {
    for (const reference of getConnectionSourceReferences(assign.lhsConnection || getStructuralReference(assign.lhs))) assignTargets.add(reference.rootName);
  }
  const getNamedLogicLiteral = (reference) => {
    if (!options.useLogicalConstants || reference.kind !== "reference" || reference.selector || reference.escapedRoot || reference.escaped) return null;
    const root = reference.rootName || reference.name;
    const spelling = namedLogicConstants.get(root), declaration = declarations.get(root);
    if (!spelling || assignTargets.has(root) || parameterNames.has(root) || (declaration && declaration.declaredKind !== "implicit")) return null;
    return { ...makeSignalLiteral(spelling, reference.span), profileSource: "logical-constants" };
  };
  const expressionScope = {
    findDeclaration(name) {
      const declaration = declarations.get(name);
      return declaration?.declaredKind === "implicit" && parameterNames.has(name) ? undefined : declaration;
    },
    getNamedLogicLiteral,
    isParameter: (name) => parameterNames.has(name),
    resolveParameter: (name) => parameterEnvironment.resolve(name),
    evaluateConstant: (syntax) => parameterEnvironment.evaluate(syntax).value
  };
  const diagnostics = [], diagnosticKeys = new Set(), requests = [], pinRequests = new WeakMap(), portRequests = new WeakMap();
  const assignRequests = new WeakMap(), assignRequestList = [], referenceRequests = new WeakMap();
  const selectedRoots = new Set(options.forceDetailedSignals || []), literalNames = new Set();
  const signalNames = new Set(declarations.keys());
  if (options.connectionMode === "bits") {
    for (const [name, declaration] of declarations) if (declaration.range?.width > 1 || declaration.rangeExpression) selectedRoots.add(name);
  }
  let reservedBits = 0, materializedBits = 0;
  // Count actual fallbacks before diagnostics are de-duplicated or capped.
  let compactReferences = 0, compactCompounds = 0, compactSegments = 0, unresolvedBoundaries = 0;
  let compactAssignments = 0, compactAssignLanes = 0;
  const report = (code, sequence, reason, extra = {}) => {
    const net = sequence?.rootName || (sequence?.kind === "literal" ? "literal" : "");
    const key = connectionKey(code, net, reason, sequence?.left, sequence?.right);
    if (diagnosticKeys.has(key) || diagnostics.length >= LIBERTY_LIMITS.maxDiagnostics) return;
    diagnosticKeys.add(key);
    const span = sequence?.span;
    diagnostics.push({ code, severity: "warning", operation: "netlist.connections.resolve", moduleName: module.name,
      net, reason, partial: true, ...(span ? { span, ...span } : {}), ...extra,
      message: `${net || "Connection"}: ${reason}` });
  };
  const resolve = (connection, depth = 0) => {
    if (!connection) return { kind: "empty", width: 0 };
    if (depth > 128) return { kind: "opaque", width: null, reason: "connection-depth-limit" };
    if (connection.kind === "concat") {
      const items = (connection.items || []).map((item) => resolve(item, depth + 1));
      for (const item of items) for (const root of signalRoots(item)) selectedRoots.add(root);
      return { ...concatSignalSequences(items, connection.span), name: "concatenation",
        ...(items.some((item) => item.reason) ? { reason: items.find((item) => item.reason).reason } : {}) };
    }
    if (connection.kind && connection.kind !== "reference") {
      if (["group", "select", "repeat", "cast", "literal"].includes(connection.kind)) {
        const sequence = resolveConnectionSequence(connection, expressionScope);
        for (const root of signalRoots(sequence)) selectedRoots.add(root);
        return sequence;
      }
      return { kind: "opaque", width: null, name: "unsupported expression", span: connection.span,
        reason: "unsupported-pin-expression" };
    }
    const reference = getStructuralReference(connection);
    const namedConstant = getNamedLogicLiteral(reference);
    if (namedConstant) return namedConstant;
    if (reference.literal) return makeSignalLiteral(reference.name, reference.span);
    const declaration = expressionScope.findDeclaration(reference.rootName);
    if ((!declaration && parameterNames.has(reference.rootName)) || (!declaration?.range && declaration?.rangeExpression)) {
      return resolveConnectionSequence(reference, expressionScope);
    }
    const selector = reference.selector;
    const left = selector?.kind === "bit" ? selector.index : selector?.left ?? declaration?.range?.msb;
    const right = selector?.kind === "bit" ? selector.index : selector?.right ?? declaration?.range?.lsb;
    if (selector) selectedRoots.add(reference.rootName);
    const scalar = left === undefined && right === undefined;
    const width = scalar ? 1 : Math.abs(left - right) + 1;
    const sequence = { ...reference, kind: "reference", left: scalar ? 0 : left, right: scalar ? 0 : right,
      width, signed: !selector && declaration?.signed === true, scalar, span: reference.span || declaration?.span };
    if (!sequence.scalar && (!Number.isSafeInteger(left) || !Number.isSafeInteger(right) ||
      !Number.isSafeInteger(width))) {
      sequence.reason = "unsafe-vector-range";
      report("vector-width-limit", sequence, sequence.reason, { width });
    } else if (selector && declaration?.range && (Math.min(left, right) < Math.min(declaration.range.msb, declaration.range.lsb) ||
      Math.max(left, right) > Math.max(declaration.range.msb, declaration.range.lsb) ||
      width > 1 && (left < right) !== (declaration.range.msb < declaration.range.lsb))) {
      sequence.reason = "invalid-vector-selection";
      report("vector-range-invalid", sequence, sequence.reason, { left, right });
    }
    return sequence;
  };
  const register = (key, connection) => {
    const sequence = resolve(connection);
    const request = { key, sequence, cost: 0, endpoints: null, allowed: true, detail: false };
    requests.push(request);
    return request;
  };
  for (const port of module.ports || []) {
    portRequests.set(port, register("port:" + JSON.stringify([port.name, port.direction]), declarationReference(port)));
  }
  for (const cell of module.cells || []) for (const pin of cell.pins || []) {
    const connection = getPinConnectionStructure(pin);
    if (!connection) continue;
    if (connection.kind === "reference" && !connection.literal) {
      const reference = getStructuralReference(connection);
      if (reference.selector) selectedRoots.add(reference.rootName);
      const declaration = expressionScope.findDeclaration(reference.rootName);
      const parameter = !declaration && parameterNames.has(reference.rootName);
      if (!parameter && (reference.selector?.kind === "bit" || (!getNamedLogicLiteral(reference) &&
          !reference.selector && !declaration?.range && !declaration?.rangeExpression))) {
        signalNames.add(reference.rootName);
        continue;
      }
    }
    // The first two JSON fields decide the budget order for distinct pins.
    // Only duplicate instance/pin pairs need the structural tie-breaker.
    const prefix = JSON.stringify([cell.instance, pin.pin]).slice(0, -1) + ",";
    const request = register("pin:" + prefix, connection);
    request.pinConnection = connection;
    pinRequests.set(pin, request);
  }
  const truncatedAssignSources = new Set();
  for (const assign of module.assigns || []) {
    const lhs = assign.lhsConnection || getStructuralReference({ name: assign.lhs, displayName: assign.lhsDisplayName });
    const rhs = assign.rhsConnection || getStructuralReference({ name: assign.rhs, displayName: assign.rhsDisplayName,
      ...(assign.rhsKind === "literal" ? { literal: true } : {}) });
    const key = "assign:" + JSON.stringify([connectionSignature(lhs), connectionSignature(rhs)], ignoreSourceSpan);
    const pair = { lhs: register(key + ":lhs", lhs), rhs: register(key + ":rhs", rhs), endpoints: null };
    const mapped = mapSignalAssignment(pair.lhs.sequence, pair.rhs.sequence, MAXIMUM_COMPACT_CONNECTION_SEGMENTS);
    pair.plan = { lhs: pair.lhs.sequence, rhs: pair.rhs.sequence, ...mapped };
    if (!mapped.issue) {
      pair.rhs.presentationSequence = mapped.resized;
      if (mapped.discardedPrefix) signalRoots(pair.rhs.sequence, truncatedAssignSources);
      // Lowered submodule input conversions feed a single formal pin. The
      // compact slice retains that slot unless another use requires detail.
      if ((mapped.discardedPrefix && !assign.inputConversion) || mapped.extensionWidth) {
        // A resize is an implicit selection. Reserve detail with the entire
        // connected group, just as for an explicit source/target slice.
        signalRoots(pair.lhs.sequence, selectedRoots);
        signalRoots(pair.rhs.sequence, selectedRoots);
      }
    }
    assignRequests.set(assign, pair); assignRequestList.push(pair);
  }
  // Whole-only connections retain their legacy single endpoint. A selector,
  // concat or selected alias participant makes the connected roots detailed.
  const rootParents = new Map();
  const rootFind = (name) => {
    if (!rootParents.has(name)) rootParents.set(name, name);
    let root = name;
    while (rootParents.get(root) !== root) root = rootParents.get(root);
    while (rootParents.get(name) !== name) { const next = rootParents.get(name); rootParents.set(name, root); name = next; }
    return root;
  };
  for (const pair of assignRequestList) {
    const roots = [...signalRoots(pair.lhs.sequence), ...signalRoots(pair.rhs.sequence)];
    if (!roots.length) continue;
    for (const name of roots) {
      const left = rootFind(roots[0]), right = rootFind(name);
      rootParents.set(left < right ? right : left, left < right ? left : right);
    }
  }
  const detailedGroups = new Set([...selectedRoots].map(rootFind));
  for (const name of rootParents.keys()) if (detailedGroups.has(rootFind(name))) selectedRoots.add(name);
  const needsDetail = (sequence) => ["concat", "repeat"].includes(sequence.kind) ||
    sequence.kind === "reference" && selectedRoots.has(sequence.rootName);
  const setDetail = (request, detail = needsDetail(request.sequence)) => {
    request.detail = detail;
    // A bit explicitly named in the source already costs one reference. Only
    // expansion of a single source reference consumes the detail budget.
    const sequence = request.presentationSequence || request.sequence;
    request.cost = detail && sequence.width > 1 && Number.isSafeInteger(sequence.width)
      && !sequence.reason ? sequence.width : 0;
  };
  for (const request of requests) {
    signalRoots(request.sequence, signalNames, literalNames);
    setDetail(request);
  }
  for (const pair of assignRequestList) {
    if (!pair.lhs.detail && !pair.rhs.detail) continue;
    if (pair.plan.resized) signalRoots(pair.plan.resized, signalNames, literalNames);
    setDetail(pair.lhs, true);
    setDetail(pair.rhs, true);
    // A scalar comparison or literal may expand to a vector with no vector
    // root of its own. Reserve it with the target, or a mid-sized budget
    // could leave a compact high fill driving individually expanded loads.
    if (pair.rhs.cost && pair.lhs.cost) pair.rhs.assignmentTarget = pair.lhs.sequence;
  }
  // A root named "q[0]" and bit 0 of root "q" are different identities.
  // Resolved connections can introduce roots absent from the declarations.
  const ambiguousRoots = new Map();
  let maximumLeadingSlashes = 0;
  for (const name of signalNames) {
    if (typeof name !== "string") continue;
    const match = name.match(/^(.*)\[-?\d+(?::-?\d+)?\]$/);
    if (match && (selectedRoots.has(match[1]) || declarations.get(match[1])?.range) || literalNames.has(name)) {
      ambiguousRoots.set(name, match?.[1]);
    }
    maximumLeadingSlashes = Math.max(maximumLeadingSlashes, name.match(/^\\*/)[0].length);
  }
  const qualification = "\\".repeat(maximumLeadingSlashes + 1);
  const qualifiedRoots = new Map();
  // Compact selections append one range to the canonical root. Alternate
  // reserved prefixes along ambiguous parent chains to keep those keys
  // distinct from scalar roots. Sorting puts each exact prefix first.
  for (const rootName of [...ambiguousRoots.keys()].sort()) {
    const parent = ambiguousRoots.get(rootName);
    const prefix = qualifiedRoots.get(parent) === qualification + parent ? qualification + qualification : qualification;
    qualifiedRoots.set(rootName, prefix + rootName);
  }
  const netKey = (rootName, bitIndex) => bitIndex === undefined
    ? qualifiedRoots.get(rootName) ?? rootName : `${rootName}[${bitIndex}]`;
  // Every use of a detailed signal must agree on its representation. Reserve
  // connected request groups together, so a detailed load cannot outlive an
  // over-budget whole-bus driver and manufacture an implicit bit source.
  const orderedRequests = requests.toSorted(compareRequests);
  const parents = orderedRequests.map((_, index) => index), ownerByRoot = new Map();
  const find = (index) => {
    while (parents[index] !== index) { parents[index] = parents[parents[index]]; index = parents[index]; }
    return index;
  };
  orderedRequests.forEach((request, index) => {
    if (request.pinConnection) request.pinConnection = null;
    if (request.sequence.reason) return;
    const roots = detailedRoots(request.sequence);
    if (request.assignmentTarget) detailedRoots(request.assignmentTarget, roots);
    for (const root of roots) {
      const group = rootFind(root);
      if (ownerByRoot.has(group)) {
        const left = find(index), right = find(ownerByRoot.get(group));
        parents[Math.max(left, right)] = Math.min(left, right);
      } else ownerByRoot.set(group, index);
    }
  });
  const groups = new Map();
  orderedRequests.forEach((request, index) => {
    const key = find(index);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(request);
  });
  const unavailableRoots = new Set();
  for (const group of groups.values()) {
    const cost = group.reduce((sum, request) => sum + request.cost, 0);
    const allowed = Number.isSafeInteger(cost) && reservedBits + cost <= maximumMaterializedBits;
    if (allowed) reservedBits += cost;
    for (const request of group) {
      request.allowed = allowed;
      if (!allowed) for (const root of detailedRoots(request.sequence)) unavailableRoots.add(root);
    }
  }
  function reserve(request) {
    setDetail(request, request.forceDetail || needsDetail(request.sequence));
    request.allowed = Number.isSafeInteger(request.sequence.width) && !request.sequence.reason &&
      reservedBits + request.cost <= maximumMaterializedBits &&
      !(request.sequence.kind === "reference" && !request.ignoreDisplayGroup && unavailableRoots.has(request.sequence.rootName));
    if (request.allowed) reservedBits += request.cost;
  }
  const boundary = (sequence, reason) => {
    if (reason === "bit-detail-budget") unresolvedBoundaries++;
    report(reason === "unsupported-pin-expression" ? reason : reason === "invalid-vector-selection" ? "vector-range-invalid" : "vector-width-limit",
      sequence, reason, { width: sequence.width, maximumMaterializedBits });
    return [{ name: sequence.kind === "reference" ? netKey(sequence.rootName) : sequence.name || "connection",
      displayName: sequence.displayName || sequence.name || "connection", rootName: sequence.rootName,
      width: sequence.width, unresolved: true, connectionIssue: reason === "unsupported-pin-expression" ? reason
        : reason === "invalid-vector-selection" ? "vector-range-invalid" : "vector-width-limit" }];
  };
  const enumerate = (sequence, result, detail) => {
    if (sequence.kind === "empty") return;
    if (sequence.kind === "concat") {
      for (const item of sequence.items) enumerate(item, result, true);
    } else if (sequence.kind === "repeat") {
      if (!detail) result.push({ ...sequence, name: "replication", displayName: "replication" });
      else for (let index = 0; index < sequence.count; index++) enumerate(sequence.item, result, true);
    } else if (sequence.kind === "slice" || sequence.kind === "fill") {
      for (let offset = 0; offset < sequence.width; offset++) {
        const bit = querySignalSequence(sequence, { start: offset, width: 1 }).runs[0]?.segment;
        if (bit?.kind === "slice" && bit.item.kind === "literal") {
          appendLiteralBit(result, readSignalLiteralBit(bit.item, bit.start), bit.item.name, bit.start);
        } else if (bit?.kind === "fill") appendLiteralBit(result, bit.digits, null, offset);
        else if (bit?.kind === "reference" || bit?.kind === "literal") enumerate(bit, result, true);
      }
    } else if (sequence.kind === "literal") {
      if (!detail || sequence.width === 1) result.push({ ...sequence, name: sequence.name, literal: true });
      else for (let index = 0; index < sequence.width; index++) {
        appendLiteralBit(result, readSignalLiteralBit(sequence, index), sequence.name, sequence.width - 1 - index);
      }
    } else if (sequence.scalar || !detail) {
      result.push({ ...sequence, name: netKey(sequence.rootName), escaped: sequence.escapedRoot });
    } else {
      const step = sequence.left <= sequence.right ? 1 : -1;
      const rootDisplayName = sequence.rootDisplayName || sequence.rootName;
      for (let index = sequence.left; ; index += step) {
        result.push({ name: netKey(sequence.rootName, index), rootName: sequence.rootName,
          ...(rootDisplayName !== sequence.rootName ? { rootDisplayName } : {}),
          displayName: `${rootDisplayName}${sequence.escapedRoot ? " " : ""}[${index}]`,
          selector: { kind: "bit", index }, bitIndex: index, width: 1, escaped: false,
          ...(sequence.span ? { span: sequence.span } : {}) });
        if (index === sequence.right) break;
      }
    }
  };
  const project = (request, compactCompoundPin = false) => {
    if (request.endpoints) return request.endpoints;
    const sequence = request.presentationSequence || request.sequence;
    if (sequence.kind === "empty") return request.endpoints = [];
    const failure = sequence.reason || (sequence.width === null ? "unsupported-pin-expression" : !request.allowed ? "bit-detail-budget" : null);
    if (failure) {
      if (compactCompoundPin && failure === "bit-detail-budget" && ["concat", "repeat", "slice", "fill", "literal"].includes(sequence.kind)) {
        const compact = compactConnectionEndpoints(sequence);
        if (compact) {
          compactCompounds++;
          compactSegments += compact.length;
          report("vector-width-limit", sequence, failure, { width: sequence.width, maximumMaterializedBits,
            compactSegments: compact.length });
          return request.endpoints = compact;
        }
      }
      const declaredRange = declarations.get(sequence.rootName)?.range;
      if (failure !== "bit-detail-budget" || sequence.kind !== "reference" ||
          !sequence.scalar && !declaredRange) {
        return request.endpoints = boundary(sequence, failure);
      }
      compactReferences++;
      report("vector-width-limit", sequence, failure, { width: sequence.width, maximumMaterializedBits });
      const compactRange = !sequence.scalar && (sequence.left !== declaredRange.msb || sequence.right !== declaredRange.lsb);
      const signalId = netKey(sequence.rootName);
      return request.endpoints = [{
        ...sequence, name: compactRange ? compactSignalDisplayKey(signalId, sequence.left, sequence.right) : signalId,
        displayName: compactRange ? `${sequence.rootDisplayName || sequence.rootName}${sequence.escapedRoot ? " " : ""}[${sequence.left === sequence.right ? sequence.left : `${sequence.left}:${sequence.right}`}]` : sequence.rootDisplayName || sequence.rootName,
        materializationLimited: true, compactRange, sequenceIndex: 0,
        ...(compactRange && sequence.width === 1 ? { bitIndex: sequence.left } : {})
      }];
    }
    const result = [];
    enumerate(sequence, result, request.detail);
    materializedBits += request.cost;
    return request.endpoints = result.map((endpoint, index) => ({ ...endpoint, sequenceIndex: index }));
  };
  // A compound source does not become disconnected when the optional bit
  // detail budget is full. Keep one slot per source segment and retain repeat
  // provenance; neither vector width nor repeat count controls this work.
  function compactConnectionEndpoints(sequence) {
    const result = [], pending = [{ sequence, position: 0, repetitions: [] }];
    let work = 0;
    for (let cursor = 0; cursor < pending.length; cursor++) {
      if (++work > MAXIMUM_COMPACT_CONNECTION_SEGMENTS) return null;
      const entry = pending[cursor];
      const queried = querySignalSequence(entry.sequence, { maximumSegments: MAXIMUM_COMPACT_CONNECTION_SEGMENTS - work + 1 });
      if (queried.issue) return null;
      for (const { segment, sequencePosition } of queried.runs) {
        const position = entry.position + sequencePosition;
        if (segment.kind === "repeat") {
          if (pending.length + result.length >= MAXIMUM_COMPACT_CONNECTION_SEGMENTS) return null;
          pending.push({ sequence: segment.item, position,
            repetitions: [...entry.repetitions, { count: segment.count, width: segment.item.width }] });
          continue;
        }
        if (result.length >= MAXIMUM_COMPACT_CONNECTION_SEGMENTS) return null;
        const common = { ...segment, materializationLimited: true, compactConnection: true, sequenceIndex: position,
          ...(entry.repetitions.length ? { connectionRepetitions: entry.repetitions } : {}) };
        if (segment.kind === "reference" && !segment.reason) {
          const declared = declarations.get(segment.rootName)?.range;
          const compactRange = !segment.scalar && (!declared || segment.left !== declared.msb || segment.right !== declared.lsb);
          const signalId = netKey(segment.rootName);
          result.push({ ...common, name: compactRange ? compactSignalDisplayKey(signalId, segment.left, segment.right) : signalId,
            displayName: compactRange ? `${segment.rootDisplayName || segment.rootName}${segment.escapedRoot ? " " : ""}[${segment.left === segment.right ? segment.left : `${segment.left}:${segment.right}`}]`
              : segment.rootDisplayName || segment.rootName,
            compactRange, ...(compactRange && segment.width === 1 ? { bitIndex: segment.left } : {}) });
        } else if (["literal", "fill"].includes(segment.kind) || segment.kind === "slice" && segment.item.kind === "literal") {
          const name = segment.kind === "literal" ? segment.name : segment.kind === "fill" ? `{${segment.width}{1'b${segment.digits}}}`
            : `${segment.item.name}@${segment.start}:${segment.width}`;
          const identity = signalNames.has(name) && netKey(name) === name ? qualification + name : name;
          result.push({ ...common, name: identity, displayName: name, literal: true, literalSequence: segment });
        } else return null;
      }
    }
    return result.toSorted((left, right) => left.sequenceIndex - right.sequenceIndex);
  }
  const getPinRequest = (pin) => {
    if (!pinRequests.has(pin)) {
      const request = { sequence: resolve(getPinConnectionStructure(pin)), endpoints: null };
      reserve(request); pinRequests.set(pin, request);
    }
    return pinRequests.get(pin);
  };
  return {
    get diagnostics() {
      const items = [...diagnostics, ...parameterEnvironment.diagnostics];
      if (items.length < 2) return items;
      return items.map(item => ({ item, key: JSON.stringify([item.code, item.net, item.reason, item.left, item.right]) }))
        .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0).map(({ item }) => item);
    },
    maximumMaterializedBits,
    getSignalId: netKey,
    hasTruncatedAssignRead: name => truncatedAssignSources.has(name),
    getDeclarationRange: name => declarations.get(name)?.range,
    getSignalDeclaration(name) {
      const declaration = declarations.get(name);
      if (!declaration) return null;
      const { displayName, signed, span, escaped } = declaration;
      return { name, displayName: displayName || name, signed: signed === true,
        ...(declaration.expressionResult && { expressionResult: true }),
        ...(escaped && { escaped: true }), ...(span && { span }) };
    },
    getNamedLogicLiteral,
    parameterEnvironment,
    getExpressionSequence(expression) {
      const sequence = resolveConnectionSequence(expression, expressionScope);
      const declaration = sequence.kind === "reference" && expressionScope.findDeclaration(sequence.rootName);
      return declaration?.range && !sequence.selector ? { ...sequence, range: declaration.range } : sequence;
    },
    get materializedBits() { return materializedBits; },
    get detailBudget() {
      if (!compactReferences && !compactCompounds && !compactAssignments && !unresolvedBoundaries) return null;
      return { maximumMaterializedBits, reservedBits, materializedBits, compactReferences, compactCompounds,
        compactSegments, compactAssignments, compactAssignLanes, unresolvedBoundaries };
    },
    getPinSequence(pin) { return getPinRequest(pin).sequence; },
    getPortSequence(port) { return portRequests.get(port)?.sequence || resolve(declarationReference(port)); },
    getAssignSequence(assign) {
      return assignRequests.get(assign)?.plan ?? null;
    },
    getPinWidth(pin) {
      const sequence = getPinRequest(pin).sequence;
      return sequence.reason || sequence.width === 0 ? null : sequence.width;
    },
    getPinEndpoints(pin) {
      const request = getPinRequest(pin);
      if (request.pinEndpoints) return request.pinEndpoints;
      const references = project(request, true), pinName = pin.pinDisplayName || pin.pin;
      return request.pinEndpoints = references.map((reference, index) => ({ ...reference,
        pin: references.length > 1 || pin.connection?.kind === "concat" ? `${pinName}{${references.length - 1 - index}}` : pinName,
        rawPin: pin.pin, pinDisplayName: pinName, connectionIndex: index }));
    },
    getPortEndpoints(port) {
      if (!portRequests.has(port)) {
        const request = register("external-port:" + port.name, declarationReference(port)); reserve(request); portRequests.set(port, request);
      }
      const request = portRequests.get(port);
      if (!request.portEndpoints) {
        const references = project(request);
        const attributes = projectPortAttributes(port, references);
        const range = declarations.get(port.name)?.range;
        request.portEndpoints = references.map((reference, index) => ({
          ...port, ...(range ? { range } : {}), ...reference,
          ...(attributes ? { attributes: attributes[index] } : {}),
          ...(reference.bitIndex !== undefined ? { parentName: port.name } : {})
        }));
      }
      return request.portEndpoints;
    },
    getAssignEndpoints(assign) {
      const request = assignRequests.get(assign);
      if (!request) return [];
      if (request.endpoints) return request.endpoints;
      const mapped = request.plan;
      // A wide concatenation can exceed the physical bit-detail budget while
      // still containing independently provable whole-signal assignments.
      // Preserve those compact lanes so a large neighbor does not disconnect
      // an ordinary scalar or whole-bus alias from the display graph.
      if (!request.lhs.allowed || !request.rhs.allowed || (mapped.discardedPrefix && !request.lhs.detail)) {
        if (!mapped.issue && mapped.connections.length) {
          const resized = mapped.discardedPrefix || mapped.extensionWidth;
          const compact = mapped.connections.map(segment => {
            const left = compactAssignReference(segment.lhs) || (resized && compactAssignSegment(segment.lhs));
            const right = compactAssignReference(segment.rhs) || (resized && compactAssignSegment(segment.rhs));
            return left && right ? assignLane(left, right, segment, segment.position) : null;
          });
          const proven = compact.filter(Boolean);
          if (proven.length) {
            if (!request.lhs.allowed || !request.rhs.allowed) {
              compactAssignments++;
              compactAssignLanes += proven.length;
            }
            if (proven.length !== compact.length) proven.push({
              lhs: boundary(request.lhs.sequence, "bit-detail-budget")[0],
              rhs: boundary(request.rhs.sequence, "bit-detail-budget")[0], unresolved: true
            });
            return request.endpoints = proven.map((pair, index) => ({
              ...pair, inputPin: proven.length > 1 ? `I{${proven.length - 1 - index}}` : "I",
              outputPin: proven.length > 1 ? `Z{${proven.length - 1 - index}}` : "Z"
            }));
          }
        }
      }
      const lhs = project(request.lhs), rhs = project(request.rhs);
      if (mapped.issue || lhs.length !== rhs.length || lhs.some((item, index) =>
        item.unresolved || rhs[index].unresolved || item.width !== rhs[index].width)) {
        report("connection-width-mismatch", request.lhs.sequence, "assign-width-unresolved", { lhsWidth: request.lhs.sequence.width, rhsWidth: request.rhs.sequence.width });
        return request.endpoints = [{ lhs: lhs[0], rhs: rhs[0], inputPin: "I", outputPin: "Z", unresolved: true }];
      }
      let segment = 0, position = 0;
      return request.endpoints = lhs.map((left, index) => {
        while (mapped.connections[segment + 1]?.position <= position) segment++;
        const lane = assignLane(left, rhs[index], mapped.connections[segment], position);
        position += left.width;
        return { ...lane, inputPin: lhs.length > 1 ? `I{${lhs.length - 1 - index}}` : "I",
          outputPin: lhs.length > 1 ? `Z{${lhs.length - 1 - index}}` : "Z" };
      });
    },
    getReferenceEndpoints(reference) {
      if (!referenceRequests.has(reference)) {
        // The initial budget order is sealed. External lookups reserve once
        // by reference identity and never re-enter the ordered request list.
        const request = { sequence: resolve(reference), endpoints: null };
        request.forceDetail = true;
        request.ignoreDisplayGroup = true;
        reserve(request); referenceRequests.set(reference, request);
      }
      return project(referenceRequests.get(reference));
    }
  };

  function compactAssignReference(sequence) {
    if (sequence?.kind !== "reference" || sequence.reason || !Number.isSafeInteger(sequence.width) || sequence.width < 1) return null;
    const range = declarations.get(sequence.rootName)?.range;
    if (!sequence.scalar && (!range || sequence.left !== range.msb || sequence.right !== range.lsb)) return null;
    return { ...sequence, name: netKey(sequence.rootName), displayName: sequence.rootDisplayName || sequence.rootName,
      sequenceIndex: 0, ...(sequence.width > 1 ? { materializationLimited: true } : {}) };
  }

  function compactAssignSegment(segment) {
    // At most one physical lane per run. A repeated sign bit carries its
    // multiplicity explicitly. Never expand a compound repetition here.
    // A concatenated target may split the sign run into slice(repeat(bit)).
    const run = segment.kind === "slice" ? segment.item : segment;
    const item = run.kind === "repeat" ? run.item : run;
    if (!["reference", "literal", "fill"].includes(item.kind) &&
        !(item.kind === "slice" && item.item.kind === "literal")) return null;
    const endpoints = compactConnectionEndpoints(segment);
    return endpoints?.length === 1 ? endpoints[0] : null;
  }

  function assignLane(lhs, rhs, segment, position) {
    const { sourceWidth, discardedPrefix, extension } = segment;
    const sourcePosition = extension ? segment.sourcePosition : segment.sourcePosition + (position - segment.position);
    const range = item => ({ signalId: netKey(item.rootName), left: item.bitIndex ?? item.left, right: item.bitIndex ?? item.right });
    const equivalent = !extension && !segment.repeated && segment.rhs.kind === "reference" && lhs.width === rhs.width && !rhs.literal;
    return { lhs, rhs, position, sourcePosition, sourceWidth, discardedPrefix,
      ...(extension && { extension }),
      ...(equivalent ? { lhsRange: range(lhs), rhsRange: range(rhs) } : { equivalent: false }) };
  }
}

function declarationReference(declaration) {
  return { kind: "reference", name: declaration.name, displayName: declaration.displayName || declaration.name,
    rootName: declaration.name, rootDisplayName: declaration.displayName || declaration.name,
    escapedRoot: Boolean(declaration.escaped || declaration.displayName?.startsWith("\\")), span: declaration.span };
}

// A port projects to a single compact reference or to contiguous physical
// bits in declaration order. Adjacent slots with identical coverage share
// one ordered list. No slot is allocated for an unmaterialized bit.
function projectPortAttributes(port, references) {
  if (!Array.isArray(port.attributes) || !port.attributes.some(entry => entry.targetRange || entry.bitTarget)) return null;
  const first = references[0], last = references.at(-1);
  const left = first?.bitIndex ?? first?.left, right = last?.bitIndex ?? last?.right;
  if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right) || first.scalar) return null;
  const low = Math.min(left, right), high = Math.max(left, right);
  const spans = [], boundaries = new Set([0]);
  for (const entry of port.attributes) {
    let range = entry.targetRange;
    if (!range && entry.bitTarget) {
      // Older IR has only the canonical bit spelling.
      const match = /^(.*)\[(-?\d+)\]$/.exec(entry.bitTarget);
      if (!match || match[1] !== port.name) continue;
      range = { left: Number(match[2]), right: Number(match[2]) };
    }
    let start = 0, end = references.length - 1;
    if (range) {
      if (!Number.isSafeInteger(range.left) || !Number.isSafeInteger(range.right)) continue;
      const from = Math.max(low, Math.min(range.left, range.right));
      const to = Math.min(high, Math.max(range.left, range.right));
      if (from > to) continue;
      if (first.bitIndex !== undefined) {
        start = left <= right ? from - left : left - to;
        end = left <= right ? to - left : left - from;
      }
    }
    boundaries.add(start);
    boundaries.add(end + 1);
    spans.push({ entry, start, end });
  }
  const lists = [];
  const groups = references.map((_, index) => {
    if (boundaries.has(index)) lists.push([]);
    return lists.length - 1;
  });
  for (const { entry, start, end } of spans) {
    for (let group = groups[start]; group <= groups[end]; group++) lists[group].push(entry);
  }
  return groups.map(group => lists[group]);
}

function compareRequests(left, right) {
  if (left.key !== right.key) return left.key < right.key ? -1 : 1;
  if (!left.pinConnection) return 0;
  const a = left.pinOrder ??= JSON.stringify([connectionSignature(left.pinConnection)], ignoreSourceSpan);
  const b = right.pinOrder ??= JSON.stringify([connectionSignature(right.pinConnection)], ignoreSourceSpan);
  return a < b ? -1 : a > b ? 1 : 0;
}

function connectionSignature(connection) {
  if (!connection) return "empty";
  if (connection.kind === "concat") return ["concat", (connection.items || []).map(connectionSignature)];
  const reference = getStructuralReference(connection);
  if (!["reference", "unsupported"].includes(reference.kind)) return reference;
  return [reference.kind, reference.rootName || reference.name || reference.text, reference.selector || null, Boolean(reference.literal)];
}

const ignoreSourceSpan = (key, value) => key === "span" ? undefined : value;

function detailedRoots(sequence, roots = new Set()) {
  if (sequence.kind === "reference" && !sequence.scalar) roots.add(sequence.rootName);
  if (sequence.kind === "concat") for (const item of sequence.items) detailedRoots(item, roots);
  if (["repeat", "slice"].includes(sequence.kind)) detailedRoots(sequence.item, roots);
  return roots;
}

function signalRoots(sequence, roots = new Set(), literalNames) {
  if (sequence.kind === "reference") roots.add(sequence.rootName);
  if (sequence.kind === "literal" && literalNames) {
    literalNames.add(sequence.name);
    // Expanded sequences can emit these bit spellings even when their source
    // literal was written at another width or radix.
    if (sequence.width > 1) for (const digit of "01xz") literalNames.add(`1'b${digit}`);
  }
  if (sequence.kind === "fill") literalNames?.add(`1'b${sequence.digits}`);
  if (sequence.kind === "concat") for (const item of sequence.items) signalRoots(item, roots, literalNames);
  if (["repeat", "slice"].includes(sequence.kind)) signalRoots(sequence.item, roots, literalNames);
  return roots;
}

function appendLiteralBit(result, digit, literalOrigin, bitIndex) {
  const name = `1'b${digit}`;
  result.push({ name, displayName: name, width: 1, literal: true, literalOrigin, bitIndex });
}
