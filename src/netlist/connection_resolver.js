import { LIBERTY_LIMITS } from "../contracts/liberty.js";

export const MAX_CONNECTION_VECTOR_WIDTH = 65536;
export const DEFAULT_MAXIMUM_MATERIALIZED_BITS = 4096;

// This decoder is the compatibility boundary for old, hand-built IR. New
// parser references carry rootName/selector and never need name reparsing.
export function getStructuralReference(reference) {
  if (!reference) return null;
  if (typeof reference === "string") reference = { name: reference };
  if (reference.kind && reference.kind !== "reference") return reference;
  const name = String(reference.name || "");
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
  } else if (connection.kind === "concat") {
    for (const item of connection.items || []) getConnectionSourceReferences(item, result, depth + 1);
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
  for (const declaration of [...(module.nets || []), ...(module.ports || [])]) {
    if (declaration.declaredKind === "literal") continue;
    const previous = declarations.get(declaration.name);
    if (!previous || declaration.range || previous.declaredKind === "implicit") declarations.set(declaration.name, declaration);
  }
  const diagnostics = [], diagnosticKeys = new Set(), requests = [], pinRequests = new WeakMap(), portRequests = new WeakMap();
  const assignRequests = new WeakMap(), assignRequestList = [], referenceRequests = new WeakMap(), selectedRoots = new Set(), literalNames = new Set();
  let reservedBits = 0, materializedBits = 0;
  const report = (code, sequence, reason, extra = {}) => {
    const net = sequence?.rootName || (sequence?.kind === "literal" ? "literal" : "");
    const key = JSON.stringify([code, net, reason, sequence?.left, sequence?.right]);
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
      const width = items.every((item) => Number.isSafeInteger(item.width))
        ? items.reduce((sum, item) => sum + item.width, 0) : null;
      return { kind: "concat", items, width: Number.isSafeInteger(width) ? width : null,
        span: connection.span, name: "concatenation",
        ...(items.some((item) => item.reason) ? { reason: items.find((item) => item.reason).reason } : {}) };
    }
    if (connection.kind && connection.kind !== "reference") {
      return { kind: "opaque", width: null, name: "unsupported expression", span: connection.span,
        reason: "unsupported-pin-expression" };
    }
    const reference = getStructuralReference(connection);
    if (reference.literal) {
      literalNames.add(reference.name);
      const width = literalWidth(reference.name);
      return { ...reference, kind: "literal", width };
    }
    const declaration = declarations.get(reference.rootName);
    const selector = reference.selector;
    const left = selector?.kind === "bit" ? selector.index : selector?.left ?? declaration?.range?.msb;
    const right = selector?.kind === "bit" ? selector.index : selector?.right ?? declaration?.range?.lsb;
    if (selector) selectedRoots.add(reference.rootName);
    const width = left === undefined && right === undefined ? 1 : Math.abs(left - right) + 1;
    const sequence = { ...reference, kind: "reference", left, right, width,
      scalar: left === undefined && right === undefined, span: reference.span || declaration?.span };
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
      if (reference.selector?.kind === "bit" || (!reference.selector && !declarations.get(reference.rootName)?.range)) continue;
    }
    pinRequests.set(pin, register("pin:" + JSON.stringify([cell.instance, pin.pin, connectionSignature(connection)]), connection));
  }
  for (const assign of module.assigns || []) {
    const lhs = assign.lhsConnection || getStructuralReference({ name: assign.lhs, displayName: assign.lhsDisplayName });
    const rhs = assign.rhsConnection || getStructuralReference({ name: assign.rhs, displayName: assign.rhsDisplayName,
      ...(assign.rhsKind === "literal" ? { literal: true } : {}) });
    const key = "assign:" + JSON.stringify([connectionSignature(lhs), connectionSignature(rhs)]);
    const pair = { lhs: register(key + ":lhs", lhs), rhs: register(key + ":rhs", rhs), endpoints: null };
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
  const needsDetail = (sequence) => sequence.kind === "concat" || sequence.kind === "reference" && selectedRoots.has(sequence.rootName);
  const setDetail = (request, detail = needsDetail(request.sequence)) => {
    request.detail = detail;
    // A bit explicitly named in the source already costs one reference. Only
    // expansion of a single source reference consumes the detail budget.
    request.cost = detail && request.sequence.width > 1 && Number.isSafeInteger(request.sequence.width)
      && !request.sequence.reason ? request.sequence.width : 0;
  };
  for (const request of requests) setDetail(request);
  for (const pair of assignRequestList) if (pair.lhs.detail || pair.rhs.detail) { setDetail(pair.lhs, true); setDetail(pair.rhs, true); }
  // A root named "q[0]" and bit 0 of root "q" are different identities. Only
  // ambiguous roots are qualified, preserving old scalar/mapped graph keys.
  const ambiguousRoots = new Set();
  for (const name of declarations.keys()) {
    const match = name.match(/^(.*)\[-?\d+(?::-?\d+)?\]$/);
    if (match && (selectedRoots.has(match[1]) || declarations.get(match[1])?.range) || literalNames.has(name)) ambiguousRoots.add(name);
  }
  let maximumLeadingSlashes = 0;
  for (const name of declarations.keys()) maximumLeadingSlashes = Math.max(maximumLeadingSlashes, name.match(/^\\*/)[0].length);
  const qualification = "\\".repeat(maximumLeadingSlashes + 1);
  const netKey = (rootName, bitIndex) => bitIndex === undefined
    ? (ambiguousRoots.has(rootName) ? qualification + rootName : rootName) : `${rootName}[${bitIndex}]`;
  // Every use of a detailed signal must agree on its representation. Reserve
  // connected request groups together, so a detailed load cannot outlive an
  // over-budget whole-bus driver and manufacture an implicit bit source.
  const orderedRequests = requests.toSorted((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0);
  const parents = orderedRequests.map((_, index) => index), ownerByRoot = new Map();
  const find = (index) => {
    while (parents[index] !== index) { parents[index] = parents[parents[index]]; index = parents[index]; }
    return index;
  };
  orderedRequests.forEach((request, index) => {
    for (const root of request.sequence.reason ? [] : detailedRoots(request.sequence)) {
      if (ownerByRoot.has(root)) {
        const left = find(index), right = find(ownerByRoot.get(root));
        parents[Math.max(left, right)] = Math.min(left, right);
      } else ownerByRoot.set(root, index);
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
      !(request.sequence.kind === "reference" && unavailableRoots.has(request.sequence.rootName));
    if (request.allowed) reservedBits += request.cost;
  }
  const boundary = (sequence, reason) => {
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
    } else if (sequence.kind === "literal") {
      if (!detail || sequence.width === 1) result.push({ ...sequence, name: sequence.name, literal: true });
      else for (let index = sequence.width - 1; index >= 0; index--) {
        const name = `1'b${literalBit(sequence.name, index)}`;
        result.push({ name, displayName: name, width: 1, literal: true, literalOrigin: sequence.name, bitIndex: index });
      }
    } else if (sequence.scalar || !detail) {
      result.push({ ...sequence, name: netKey(sequence.rootName), escaped: sequence.escapedRoot });
    } else {
      const step = sequence.left <= sequence.right ? 1 : -1;
      for (let index = sequence.left; ; index += step) {
        result.push({ name: netKey(sequence.rootName, index), rootName: sequence.rootName,
          displayName: `${sequence.rootDisplayName || sequence.rootName}${sequence.escapedRoot ? " " : ""}[${index}]`,
          selector: { kind: "bit", index }, bitIndex: index, width: 1, escaped: false,
          ...(sequence.span ? { span: sequence.span } : {}) });
        if (index === sequence.right) break;
      }
    }
  };
  const project = (request) => {
    if (request.endpoints) return request.endpoints;
    const sequence = request.sequence;
    if (sequence.kind === "empty") return request.endpoints = [];
    const failure = sequence.reason || (sequence.width === null ? "unsupported-pin-expression" : !request.allowed ? "bit-detail-budget" : null);
    if (failure) return request.endpoints = boundary(sequence, failure);
    const result = [];
    enumerate(sequence, result, request.detail);
    materializedBits += request.cost;
    return request.endpoints = result.map((endpoint, index) => ({ ...endpoint, sequenceIndex: index }));
  };
  const getPinRequest = (pin) => {
    if (!pinRequests.has(pin)) {
      const request = { sequence: resolve(getPinConnectionStructure(pin)), endpoints: null };
      reserve(request); pinRequests.set(pin, request);
    }
    return pinRequests.get(pin);
  };
  return {
    get diagnostics() { return diagnostics.toSorted((left, right) => {
      const a = JSON.stringify([left.code, left.net, left.reason, left.left, left.right]);
      const b = JSON.stringify([right.code, right.net, right.reason, right.left, right.right]);
      return a < b ? -1 : a > b ? 1 : 0;
    }); },
    maximumMaterializedBits,
    get materializedBits() { return materializedBits; },
    getPinWidth(pin) {
      const sequence = getPinRequest(pin).sequence;
      return sequence.reason || sequence.width === 0 ? null : sequence.width;
    },
    getPinEndpoints(pin) {
      const request = getPinRequest(pin);
      if (request.pinEndpoints) return request.pinEndpoints;
      const references = project(request), pinName = pin.pinDisplayName || pin.pin;
      return request.pinEndpoints = references.map((reference, index) => ({ ...reference,
        pin: references.length > 1 || pin.connection?.kind === "concat" ? `${pinName}{${references.length - 1 - index}}` : pinName,
        rawPin: pin.pin, pinDisplayName: pinName, connectionIndex: index }));
    },
    getPortEndpoints(port) {
      if (!portRequests.has(port)) {
        const request = register("external-port:" + port.name, declarationReference(port)); reserve(request); portRequests.set(port, request);
      }
      const request = portRequests.get(port);
      if (!request.portEndpoints) request.portEndpoints = project(request).map((reference) => {
        const bit = reference.bitIndex !== undefined;
        const attributes = bit && port.attributes?.length
          ? port.attributes.filter((attribute) => !attribute.bitTarget || attribute.bitTarget === `${port.name}[${reference.bitIndex}]`)
          : port.attributes;
        return { ...port, ...reference, ...(attributes ? { attributes } : {}), ...(bit ? { parentName: port.name } : {}) };
      });
      return request.portEndpoints;
    },
    getAssignEndpoints(assign) {
      const request = assignRequests.get(assign);
      if (!request) return [];
      if (request.endpoints) return request.endpoints;
      const lhs = project(request.lhs), rhs = project(request.rhs);
      if (lhs.length !== rhs.length || lhs.some((item) => item.unresolved) || rhs.some((item) => item.unresolved)) {
        report("connection-width-mismatch", request.lhs.sequence, "assign-width-unresolved", { lhsWidth: request.lhs.sequence.width, rhsWidth: request.rhs.sequence.width });
        return request.endpoints = [{ lhs: lhs[0], rhs: rhs[0], inputPin: "I", outputPin: "Z", unresolved: true }];
      }
      return request.endpoints = lhs.map((left, index) => ({ lhs: left, rhs: rhs[index],
        inputPin: lhs.length > 1 ? `I{${lhs.length - 1 - index}}` : "I",
        outputPin: lhs.length > 1 ? `Z{${lhs.length - 1 - index}}` : "Z" }));
    },
    getReferenceEndpoints(reference) {
      if (!referenceRequests.has(reference)) {
        const request = register("external-reference:" + connectionSignature(reference), reference);
        request.forceDetail = true; reserve(request); referenceRequests.set(reference, request);
      }
      return project(referenceRequests.get(reference));
    }
  };
}

function declarationReference(declaration) {
  return { kind: "reference", name: declaration.name, displayName: declaration.displayName || declaration.name,
    rootName: declaration.name, rootDisplayName: declaration.displayName || declaration.name,
    escapedRoot: Boolean(declaration.escaped || declaration.displayName?.startsWith("\\")), span: declaration.span };
}

function connectionSignature(connection) {
  if (!connection) return "empty";
  if (connection.kind === "concat") return JSON.stringify(["concat", (connection.items || []).map(connectionSignature)]);
  const reference = getStructuralReference(connection);
  return JSON.stringify([reference.kind, reference.rootName || reference.name || reference.text, reference.selector || null, Boolean(reference.literal)]);
}

function detailedRoots(sequence, roots = new Set()) {
  if (sequence.kind === "reference" && !sequence.scalar) roots.add(sequence.rootName);
  if (sequence.kind === "concat") for (const item of sequence.items) detailedRoots(item, roots);
  return roots;
}

function signalRoots(sequence, roots = new Set()) {
  if (sequence.kind === "reference") roots.add(sequence.rootName);
  if (sequence.kind === "concat") for (const item of sequence.items) signalRoots(item, roots);
  return roots;
}

function literalWidth(name) {
  const sized = name.match(/^(\d+)'/);
  if (sized) return Number.isSafeInteger(Number(sized[1])) && Number(sized[1]) > 0 ? Number(sized[1]) : null;
  if (/^'[01xXzZ]$/.test(name)) return 1;
  const based = name.match(/^'[sS]?([bBoOdDhH])([0-9a-fA-FxXzZ?_]+)$/);
  if (based) return Math.max(32, based[2].replace(/_/g, "").length * ({ b: 1, o: 3, h: 4 }[based[1].toLowerCase()] || 4));
  if (!/^-?\d+$/.test(name) || name.length > 4096) return null;
  const value = BigInt(name), magnitude = value < 0n ? ~value : value;
  return Math.max(32, magnitude.toString(2).length + 1);
}

function literalBit(name, index) {
  if (/^-?\d+$/.test(name)) return ((BigInt(name) >> BigInt(index)) & 1n).toString();
  const match = name.match(/^(?:\d+)?'[sS]?([bBoOdDhH])([0-9a-fA-FxXzZ?_]+)$/);
  if (!match) return "0";
  const radix = match[1].toLowerCase(), digits = match[2].replace(/_/g, "").toLowerCase();
  if (radix === "d") {
    if (/[xz?]/.test(digits)) return digits.includes("z") || digits.includes("?") ? "z" : "x";
    return ((BigInt(digits) >> BigInt(index)) & 1n).toString();
  }
  const bits = { b: 1, o: 3, h: 4 }[radix], digit = digits.at(-1 - Math.floor(index / bits));
  if (!digit) return /^[xz?]/.test(digits) ? (digits[0] === "?" ? "z" : digits[0]) : "0";
  if (/[xz?]/.test(digit)) return digit === "?" ? "z" : digit;
  return String((parseInt(digit, radix === "b" ? 2 : radix === "o" ? 8 : 16) >> (index % bits)) & 1);
}
