// Public, transport-independent contract. Callers own request lifetimes and logging.
export const PROVIDER_PROTOCOL = "ngb-provider/1.0";
export const PROVIDER_PROTOCOL_VERSION = "1.0";
export const PROVIDER_LIMITS = Object.freeze({
  maxResponseBytes: 32 * 1024 * 1024, maxValues: 1000000, maxDepth: 64,
  maxStringLength: 65536, maxTotalCharacters: 8 * 1024 * 1024,
  maxArrayLength: 200000, maxVectorWidth: 65536, maxOccurrenceDepth: 64,
  maxObjects: 100000, maxTraceNodes: 50000, maxHierarchyDepth: 64, maxTraceCheckpoints: 32
});
export const PROVIDER_ERROR_CODES = Object.freeze({
  PROVIDER_UNREACHABLE: -32001, PROVIDER_TIMEOUT: -32002, PROVIDER_BUSY: -32003,
  PROVIDER_UNAUTHORIZED: -32004, STALE_REVISION: -32005, OBJECT_NOT_FOUND: -32006,
  BUDGET_EXCEEDED: -32007, CANCELLED: -32008
});

export class ProviderDtoError extends Error {
  constructor(path, reason) {
    super(`Invalid Provider DTO at ${path}: ${reason}`);
    this.name = "ProviderDtoError";
    this.code = "provider.invalid-dto";
    this.path = path;
    this.diagnostic = Object.freeze({ code: this.code, fieldPath: path, reason });
  }
}

const fail = (path, reason) => { throw new ProviderDtoError(path, reason); };
const ref = name => ({ $ref: `#/$defs/${name}` });
const text = (maxLength = PROVIDER_LIMITS.maxStringLength, minLength = 1) => ({ type: "string", minLength, maxLength });
const integer = (minimum = 0, maximum = Number.MAX_SAFE_INTEGER) => ({ type: "integer", minimum, maximum });
const boolean = { type: "boolean" }, real = { type: "number" };
const enumeration = (...values) => ({ enum: values });
const nullable = schema => ({ anyOf: [schema, { type: "null" }] });
const array = (items, maxItems = PROVIDER_LIMITS.maxObjects, minItems = 0) => ({ type: "array", items, minItems, maxItems });
const object = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const rootedObject = (properties, required = Object.keys(properties)) => object({ ...properties, rootModuleName: text() }, required);
const withOptional = (schema, properties) => ({ ...schema, properties: { ...schema.properties, ...properties } });
const identity = { canonicalId: text(), displayName: text(), escaped: boolean };
const direction = enumeration("input", "output", "inout", "unknown");
const path = array(text(), PROVIDER_LIMITS.maxOccurrenceDepth);
const range = nullable(ref("range")), signalSpan = nullable(ref("signalSpan"));
const binding = array(ref("parameter"), 4096);
const revision = integer(1), requestId = { anyOf: [text(256), integer(1)] };
const scope = { designId: text(), revision };
const moduleScope = { ...scope, moduleName: text(), occurrencePath: path };
const moduleFields = { ...identity, designId: text(), sourceRevision: revision, occurrencePath: path,
  parameterBinding: binding, ports: array(ref("port")), nets: array(ref("net")),
  cells: array(ref("cell")), connections: array(ref("connection"), PROVIDER_LIMITS.maxArrayLength),
  assigns: array(ref("assign")), diagnostics: array(ref("diagnostic"), 1000) };

const searchKind = enumeration("module", "cell", "port", "net");
const definitions = {
  range: object({ msb: integer(-Number.MAX_SAFE_INTEGER), lsb: integer(-Number.MAX_SAFE_INTEGER) }),
  signalSpan: object({ signalId: text(), left: integer(-Number.MAX_SAFE_INTEGER), right: integer(-Number.MAX_SAFE_INTEGER) }),
  parameter: object({ ...identity, value: { anyOf: [text(), real, boolean] } }),
  port: withOptional(object({ ...identity, direction, range, signalSpan }), { sourceRef: ref("objectRef") }),
  net: withOptional(object({ ...identity, range, signalSpan, declaredKind: enumeration("wire", "tri", "reg", "logic", "implicit", "port") },
    [...Object.keys(identity), "range", "signalSpan"]), { sourceRef: ref("objectRef") }),
  pin: object({ ...identity, direction, range }),
  cell: withOptional(object({ ...identity, type: text(), isHinst: boolean, moduleName: nullable(text()),
    parameterBinding: binding, pins: array(ref("pin"), 65536), blackbox: boolean },
  [...Object.keys(identity), "type", "isHinst", "moduleName", "parameterBinding", "pins"]), { sourceRef: ref("objectRef") }),
  reference: object({ kind: { const: "reference" }, ...identity, signalSpan }),
  constant: object({ kind: { const: "constant" }, bits: { ...text(PROVIDER_LIMITS.maxVectorWidth), pattern: "^[01xz]+$" } }),
  concat: object({ kind: { const: "concat" }, items: array(ref("signal"), 4096, 1) }),
  repeat: object({ kind: { const: "repeat" }, count: integer(1, PROVIDER_LIMITS.maxVectorWidth), item: ref("signal") }),
  signal: { anyOf: [ref("reference"), ref("constant"), ref("concat"), ref("repeat")] },
  lvalue: { anyOf: [ref("reference"), object({ kind: { const: "concat" }, items: array(ref("lvalue"), 4096, 1) })] },
  connection: object({ cellId: text(), pinId: text(), signal: nullable(ref("signal")) }),
  assign: object({ ...identity, lhs: ref("lvalue"), rhs: ref("signal") }),
  diagnostic: object({ severity: enumeration("info", "warning", "error"), code: text(256), message: text(4096),
    objectId: text(), fieldPath: text(1024) }, ["severity", "code", "message"]),
  objectRef: object({ ...identity, kind: enumeration("module", "cell", "port", "net", "pin"),
    moduleName: text(), occurrencePath: path, signalSpan, terminalId: text() },
  [...Object.keys(identity), "kind", "moduleName", "occurrencePath", "signalSpan"]),
  searchHit: withOptional(object({ ...identity, kind: searchKind, moduleName: text(), occurrencePath: path, signalSpan }),
    { cellType: text(), childCount: integer() }),
  hierarchyNode: object({ ...identity, moduleName: text(), canonicalPath: path, childCount: integer(),
    leafCount: integer(), isCycle: boolean, parameterBinding: binding }),
  moduleGraph: rootedObject(moduleFields),
  boundary: object({ objectRef: ref("objectRef"), reason: enumeration("budget", "blackbox", "unconnected", "cycle", "unsupported") }),
  timingRecord: { ...object({ objectRef: ref("objectRef"), slack: real, arrival: real, required: real,
    slew: real, capacitance: real }, ["objectRef"]),
  anyOf: ["slack", "arrival", "required", "slew", "capacitance"].map(key => ({ required: [key] })) },
  timingPath: object({ ...identity, start: ref("objectRef"), end: ref("objectRef"), slack: real,
    points: array(ref("timingRecord")) }),
  error: { anyOf: [object({ code: enumeration(-32700, -32600, -32601, -32602, -32603), message: text(4096) }),
    object({ code: enumeration(...Object.values(PROVIDER_ERROR_CODES)), message: text(4096),
      data: object({ code: enumeration(...Object.keys(PROVIDER_ERROR_CODES)), retryAfterMs: integer(0, 60000) }, ["code"]) })] },
  providerStateEvent: withOptional(object({ type: { const: "provider.state" }, eventId: integer(1), designId: text(),
    state: enumeration("idle", "busy") }), { operation: text(128), retryAfterMs: integer(0, 60000) }),
  revisionEvent: object({ type: { const: "revision.changed" }, eventId: integer(1), designId: text(),
    newRevision: revision, changeSummary: text(4096), cellMappingAvailable: boolean },
  ["type", "eventId", "designId", "newRevision"])
};

const params = {
  "provider.getCapabilities": object({}),
  "design.getInfo": object({}),
  "design.getHierarchy": rootedObject({ ...scope, parentOccurrencePath: path,
    depth: integer(1, PROVIDER_LIMITS.maxHierarchyDepth), limit: integer(1, PROVIDER_LIMITS.maxObjects), cursor: nullable(text(4096)) }),
  "design.getModuleGraph": rootedObject({ ...moduleScope, includeLeafCells: boolean }),
  "design.searchObjects": withOptional(rootedObject({ ...scope, query: text(256), limit: integer(1, 200),
    cursor: nullable(text(4096)), requestId }), { occurrencePath: path, kinds: { ...array(searchKind, 4, 1), uniqueItems: true } }),
  "design.traceSubgraph": { anyOf: [rootedObject({ ...moduleScope, ...traceFields("cone"),
    roots: array(ref("objectRef"), 64, 1), faninDepth: integer(0, 64), fanoutDepth: integer(0, 64) }),
  withOptional(rootedObject({ ...moduleScope, ...traceFields("path"), starts: array(ref("objectRef"), 64, 1), ends: array(ref("objectRef"), 64, 1) }),
    { through: array(ref("objectRef"), PROVIDER_LIMITS.maxTraceCheckpoints) })] },
  "timing.getOverlay": rootedObject({ ...moduleScope, scope: enumeration("module", "occurrence"), corner: text(), mode: text() }),
  "design.cancelRequest": object({ requestId }),
  "events.subscribe": object({ designId: text(), sinceRevision: integer() })
};

function traceFields(kind) {
  return { queryKind: { const: kind }, crossHierarchy: boolean, maxNodes: integer(1, PROVIDER_LIMITS.maxTraceNodes), requestId };
}

const results = {
  "provider.getCapabilities": withOptional(object({ protocol: { const: PROVIDER_PROTOCOL }, protocolVersion: { const: PROVIDER_PROTOCOL_VERSION },
    providerName: text(256), capabilities: { ...array(text(256), 64), uniqueItems: true }, readOnly: { const: true },
    limits: object({ maxNodes: integer(1, PROVIDER_LIMITS.maxObjects), maxDepth: integer(1, PROVIDER_LIMITS.maxHierarchyDepth),
      maxResponseBytes: integer(1, PROVIDER_LIMITS.maxResponseBytes) }) }),
  { timingContexts: array(object({ corner: text(), mode: text(), unit: enumeration("s", "ns", "ps", "fs") }), 64) }),
  "design.getInfo": object({ designId: text(), sourceRevision: revision,
    topModules: { ...array(text(), PROVIDER_LIMITS.maxObjects, 1), uniqueItems: true }, moduleCount: integer(1),
    updatedAt: { ...text(64), pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$" } }),
  "design.getHierarchy": rootedObject({ designId: text(), sourceRevision: revision,
    nodes: array(ref("hierarchyNode")), truncated: boolean, nextCursor: nullable(text(4096)) }),
  "design.getModuleGraph": ref("moduleGraph"),
  "design.searchObjects": rootedObject({ designId: text(), sourceRevision: revision, items: array(ref("searchHit"), 200),
    truncated: boolean, nextCursor: nullable(text(4096)) }),
  "design.traceSubgraph": rootedObject({ designId: text(), sourceRevision: revision, module: ref("moduleGraph"),
    boundaries: array(ref("boundary")), truncated: boolean }),
  "timing.getOverlay": rootedObject({ designId: text(), sourceRevision: revision, moduleName: text(), occurrencePath: path,
    staRunId: text(), corner: text(), mode: text(), unit: enumeration("s", "ns", "ps", "fs"),
    records: array(ref("timingRecord")), paths: array(ref("timingPath")) }),
  "design.cancelRequest": object({ cancelled: boolean }),
  "events.subscribe": object({ subscribed: { const: true }, designId: text(), sourceRevision: revision })
};

export const PROVIDER_METHODS = Object.freeze(Object.keys(params));
const requestSchemas = Object.fromEntries(PROVIDER_METHODS.map(method => [method,
  object({ jsonrpc: { const: "2.0" }, id: requestId, method: { const: method }, params: params[method] })]));
const responseSchemas = Object.fromEntries(PROVIDER_METHODS.map(method => [method, { anyOf: [
  object({ jsonrpc: { const: "2.0" }, id: requestId, result: results[method] }),
  object({ jsonrpc: { const: "2.0" }, id: nullable(requestId), error: ref("error") })
] }]));
// Draft 2020-12 schemas are data, usable by independent Adapter implementations.
export const PROVIDER_SCHEMAS = freeze({
  $schema: "https://json-schema.org/draft/2020-12/schema", $id: "urn:ngb:data-provider:1.0", $defs: definitions,
  params, requests: requestSchemas, results, responses: responseSchemas,
  events: { "revision.changed": ref("revisionEvent"), "provider.state": ref("providerStateEvent") }
});

export function normalizeProviderParams(method, value) {
  return normalize(methodSchema(params, method), value, "$.params");
}

// Only this codec's recursively copied, frozen and semantically validated
// records can skip a second pass in a downstream adapter. An arbitrary
// Object.freeze wrapper, a structured clone or another RPC still validates.
const verified = new WeakMap();
export function normalizeProviderResult(method, value) {
  const schema = methodSchema(results, method);
  if (verified.get(value) === method) return value;
  const result = normalize(schema, value, "$.result");
  validateResultSemantics(method, result);
  return result;
}

function validateResultSemantics(method, result) {
  if (method === "design.getModuleGraph") validateModule(result, "$.result");
  if (method === "design.traceSubgraph") {
    validateModule(result.module, "$.result.module");
    if (result.module.designId !== result.designId) fail("$.result.module.designId", "must match the trace design");
    if (result.module.sourceRevision !== result.sourceRevision) fail("$.result.module.sourceRevision", "must match the trace revision");
    if (result.rootModuleName !== undefined && result.module.rootModuleName !== result.rootModuleName)
      fail("$.result.module.rootModuleName", "must match the trace hierarchy root");
    if (result.module.cells.length + result.module.ports.length > PROVIDER_LIMITS.maxTraceNodes)
      fail("$.result.module", "trace node budget exceeded");
  }
  if (method === "design.searchObjects") {
    unique(result.items, hit => JSON.stringify([hit.moduleName, hit.occurrencePath, hit.kind, hit.canonicalId, hit.signalSpan]),
      "$.result.items", "canonicalId");
    if (result.nextCursor !== null && (!result.truncated || !result.items.length))
      fail("$.result.nextCursor", "only nonempty partial pages may be continued");
  }
  if (method === "design.getHierarchy") {
    unique(result.nodes, node => JSON.stringify(node.canonicalPath), "$.result.nodes", "canonicalPath");
    result.nodes.forEach((node, index) => unique(node.parameterBinding, item => item.canonicalId, `$.result.nodes[${index}].parameterBinding`));
    if (result.nextCursor !== null && (!result.truncated || !result.nodes.length))
      fail("$.result.nextCursor", "only nonempty partial pages may be continued");
  }
  if (method === "design.getInfo") {
    if (!Number.isFinite(Date.parse(result.updatedAt))) fail("$.result.updatedAt", "expected an RFC 3339 timestamp");
    if (result.moduleCount < result.topModules.length) fail("$.result.moduleCount", "must include all top module definitions");
  }
  verified.set(result, method);
  if (method === "design.traceSubgraph") verified.set(result.module, "design.getModuleGraph");
}

export function normalizeProviderRequest(value) {
  const request = normalize(object({ jsonrpc: { const: "2.0" }, id: requestId,
    method: enumeration(...PROVIDER_METHODS), params: { type: "object" } }), value, "$");
  validate(params[request.method], request.params, "$.params");
  return request;
}

export function normalizeProviderResponse(method, value) {
  const response = normalize(methodSchema(responseSchemas, method), value, "$");
  if (Object.hasOwn(response, "result")) validateResultSemantics(method, response.result);
  else if (response.error.data && PROVIDER_ERROR_CODES[response.error.data.code] !== response.error.code)
    fail("$.error.code", "must match the symbolic Provider error code");
  return response;
}

export function normalizeProviderEvent(value) {
  const type = value && Object.getOwnPropertyDescriptor(value, "type")?.value;
  return normalize(ref(type === "provider.state" ? "providerStateEvent" : "revisionEvent"), value, "$.event");
}

function methodSchema(collection, method) {
  if (typeof method !== "string" || !Object.hasOwn(collection, method)) fail("$.method", "unsupported Provider method");
  return collection[method];
}

function normalize(schema, value, fieldPath) {
  const copy = copyJson(value, fieldPath, { count: 0, characters: 0, seen: new WeakSet() }, 0);
  validate(schema, copy, fieldPath);
  return copy;
}

function childPath(parent, key) {
  return key.length <= 80 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? `${parent}.${key}` :
    `${parent}[${JSON.stringify(key.slice(0, 80) + (key.length > 80 ? "…" : ""))}]`;
}

function copyJson(value, fieldPath, budget, depth) {
  if (++budget.count > PROVIDER_LIMITS.maxValues) fail(fieldPath, "JSON value budget exceeded");
  if (depth > PROVIDER_LIMITS.maxDepth) fail(fieldPath, "JSON depth budget exceeded");
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail(fieldPath, "expected a finite number");
    return value;
  }
  if (typeof value === "string") {
    budget.characters += value.length;
    if (value.length > PROVIDER_LIMITS.maxStringLength || budget.characters > PROVIDER_LIMITS.maxTotalCharacters)
      fail(fieldPath, "JSON text budget exceeded");
    return value;
  }
  if (typeof value !== "object") fail(fieldPath, "expected JSON data");
  if (budget.seen.has(value)) fail(fieldPath, "cyclic JSON data");
  const isArray = Array.isArray(value), prototype = Object.getPrototypeOf(value);
  if (!isArray && prototype !== Object.prototype && prototype !== null) fail(fieldPath, "expected a plain JSON record");
  if (Object.getOwnPropertySymbols(value).length) fail(fieldPath, "Symbol properties are not JSON data");
  if (isArray && value.length > PROVIDER_LIMITS.maxArrayLength) fail(fieldPath, "JSON array budget exceeded");
  budget.seen.add(value);
  const copy = isArray ? [] : {};
  for (const key of Object.getOwnPropertyNames(value)) {
    if (isArray && key === "length") continue;
    const itemPath = isArray && /^(0|[1-9][0-9]*)$/.test(key) ? `${fieldPath}[${key}]` : childPath(fieldPath, key);
    if (["__proto__", "prototype", "constructor"].includes(key)) fail(itemPath, "prototype pollution key is forbidden");
    if (isArray && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length)) fail(itemPath, "unexpected array property");
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, "value")) fail(itemPath, "expected an enumerable data property");
    budget.characters += key.length;
    if (budget.characters > PROVIDER_LIMITS.maxTotalCharacters) fail(itemPath, "JSON text budget exceeded");
    copy[key] = copyJson(descriptor.value, itemPath, budget, depth + 1);
  }
  if (isArray) for (let index = 0; index < value.length; index++) {
    if (!Object.hasOwn(copy, index)) fail(`${fieldPath}[${index}]`, "sparse arrays are not JSON data");
  }
  budget.seen.delete(value);
  return Object.freeze(copy);
}

function resolve(schema) { return schema.$ref ? definitions[schema.$ref.slice("#/$defs/".length)] : schema; }
const unionPolicies = new WeakMap();
function unionPolicy(schema) {
  let policy = unionPolicies.get(schema);
  if (!policy) {
    const variants = schema.anyOf.map(resolve);
    const discriminator = Object.keys(variants[0].properties || {}).find(key =>
      variants.every(variant => Object.hasOwn(variant.properties?.[key] || {}, "const")) &&
      new Set(variants.map(variant => variant.properties[key].const)).size === variants.length);
    policy = { variants, discriminator, acceptsNull: variants.some(variant => variant.type === "null") };
    unionPolicies.set(schema, policy);
  }
  return policy;
}

function validate(inputSchema, value, fieldPath) {
  if (inputSchema === true) return;
  const schema = resolve(inputSchema);
  if (Object.hasOwn(schema, "const") && value !== schema.const) fail(fieldPath, "unexpected constant");
  if (schema.enum && !schema.enum.includes(value)) fail(fieldPath, "unexpected enum value");
  const kind = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (schema.type && (schema.type === "integer" ? !Number.isSafeInteger(value) : schema.type !== kind))
    fail(fieldPath, `expected ${schema.type}`);
  // Packed ranges and selectors on scalar pins are normally null. Handle
  // that declared variant without creating an exception per scalar field.
  if (schema.anyOf && !(kind === "null" && unionPolicy(schema).acceptsNull)) {
    let best;
    const { variants, discriminator } = unionPolicy(schema);
    const selected = discriminator && kind === "object" ? variants.filter(variant => variant.properties[discriminator].const === value[discriminator]) : schema.anyOf;
    if (!selected.length) fail(childPath(fieldPath, discriminator), "unknown variant");
    for (const variant of selected) {
      try { validate(variant, value, fieldPath); best = null; break; }
      catch (error) {
        if (!(error instanceof ProviderDtoError)) throw error;
        if (!best || error.path.length > best.path.length) best = error;
      }
    }
    if (best) throw best;
  }
  if (kind === "number") {
    if (schema.minimum !== undefined && value < schema.minimum || schema.maximum !== undefined && value > schema.maximum)
      fail(fieldPath, "number outside the allowed range");
  } else if (kind === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength || schema.maxLength !== undefined && value.length > schema.maxLength)
      fail(fieldPath, "string length outside the allowed range");
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) fail(fieldPath, "string does not match the required format");
  } else if (kind === "array") {
    if (value.length < (schema.minItems || 0) || schema.maxItems !== undefined && value.length > schema.maxItems)
      fail(fieldPath, "array size outside the allowed range");
    if (schema.items) value.forEach((item, index) => validate(schema.items, item, `${fieldPath}[${index}]`));
    if (schema.uniqueItems && new Set(value).size !== value.length) fail(fieldPath, "duplicate array entries");
  } else if (kind === "object") {
    for (const key of schema.required || []) if (!Object.hasOwn(value, key)) fail(childPath(fieldPath, key), "required field is missing");
    for (const key of Object.keys(value)) {
      if (schema.properties && Object.hasOwn(schema.properties, key)) validate(schema.properties[key], value[key], childPath(fieldPath, key));
      else if (schema.additionalProperties === false) fail(childPath(fieldPath, key), "unknown field");
    }
  }
  if (inputSchema.$ref === "#/$defs/range") checkWidth(value.msb, value.lsb, fieldPath);
  if (inputSchema.$ref === "#/$defs/signalSpan") checkWidth(value.left, value.right, fieldPath);
}

function checkWidth(left, right, fieldPath) {
  const width = Math.abs(left - right) + 1;
  if (!Number.isSafeInteger(width) || width > PROVIDER_LIMITS.maxVectorWidth) fail(fieldPath, "signal width exceeds the supported budget");
  return width;
}

function unique(items, key, fieldPath, field = "canonicalId") {
  const seen = new Set();
  items.forEach((item, index) => {
    const id = key(item);
    if (seen.has(id)) fail(`${fieldPath}[${index}].${field}`, "duplicate identity in the same scope");
    seen.add(id);
  });
}

function validateModule(module, fieldPath) {
  for (const key of ["ports", "nets", "cells", "assigns", "parameterBinding"]) unique(module[key], item => item.canonicalId, `${fieldPath}.${key}`);
  for (const [key, kind] of [["ports", "port"], ["nets", "net"], ["cells", "cell"]]) module[key].forEach((item, index) => {
    const source = item.sourceRef, path = `${fieldPath}.${key}[${index}].sourceRef`;
    if (!source) return;
    if (source.kind !== kind) fail(`${path}.kind`, "source identity must match the declared object kind");
    if (source.terminalId !== undefined) fail(`${path}.terminalId`, "a source declaration cannot name a pin terminal");
    if (source.signalSpan) {
      if (kind === "cell") fail(`${path}.signalSpan`, "cell source identities cannot select signal bits");
      validateSpan(source.signalSpan, { ...item, canonicalId: source.canonicalId }, `${path}.signalSpan`);
    }
  });
  const declarations = new Map(module.nets.map(net => [net.canonicalId, net]));
  module.ports.forEach((port, index) => {
    const net = declarations.get(port.canonicalId);
    if (net && (net.escaped !== port.escaped || net.range?.msb !== port.range?.msb || net.range?.lsb !== port.range?.lsb))
      fail(`${fieldPath}.ports[${index}]`, "port and net declarations disagree");
    declarations.set(port.canonicalId, port);
  });
  for (const key of ["ports", "nets"]) module[key].forEach((item, index) => {
    if (item.signalSpan) validateSpan(item.signalSpan, item, `${fieldPath}.${key}[${index}].signalSpan`);
  });
  const cells = new Map();
  module.cells.forEach((cell, index) => {
    const cellPath = `${fieldPath}.cells[${index}]`;
    if (cell.isHinst && cell.moduleName === null) fail(`${cellPath}.moduleName`, "hierarchical instances require a module identity");
    unique(cell.pins, pin => pin.canonicalId, `${cellPath}.pins`);
    unique(cell.parameterBinding, item => item.canonicalId, `${cellPath}.parameterBinding`);
    cells.set(cell.canonicalId, new Set(cell.pins.map(pin => pin.canonicalId)));
  });
  const connected = new Set();
  module.connections.forEach((connection, index) => {
    const connectionPath = `${fieldPath}.connections[${index}]`, pins = cells.get(connection.cellId);
    if (!pins) fail(`${connectionPath}.cellId`, "unknown cell identity");
    if (!pins.has(connection.pinId)) fail(`${connectionPath}.pinId`, "unknown pin identity");
    const key = JSON.stringify([connection.cellId, connection.pinId]);
    if (connected.has(key)) fail(connectionPath, "pin connection is specified more than once");
    connected.add(key);
    if (connection.signal !== null) signalWidth(connection.signal, declarations, `${connectionPath}.signal`);
  });
  module.assigns.forEach((assign, index) => {
    signalWidth(assign.lhs, declarations, `${fieldPath}.assigns[${index}].lhs`);
    signalWidth(assign.rhs, declarations, `${fieldPath}.assigns[${index}].rhs`);
  });
}

function validateSpan(span, declaration, fieldPath) {
  if (span.signalId !== declaration.canonicalId) fail(`${fieldPath}.signalId`, "must refer to the declared canonical signal");
  if (declaration.range === null) fail(fieldPath, "scalar signals do not have a packed selector");
  const { msb, lsb } = declaration.range, minimum = Math.min(msb, lsb), maximum = Math.max(msb, lsb);
  if (span.left < minimum || span.left > maximum || span.right < minimum || span.right > maximum)
    fail(fieldPath, "selector is outside the declared range");
}

function signalWidth(signal, declarations, fieldPath) {
  if (signal.kind === "reference") {
    const declaration = declarations.get(signal.canonicalId);
    if (!declaration) fail(`${fieldPath}.canonicalId`, "unknown signal identity");
    if (signal.escaped !== declaration.escaped) fail(`${fieldPath}.escaped`, "must match the declared signal identity");
    if (signal.signalSpan) {
      validateSpan(signal.signalSpan, declaration, `${fieldPath}.signalSpan`);
      return checkWidth(signal.signalSpan.left, signal.signalSpan.right, `${fieldPath}.signalSpan`);
    }
    return declaration.range ? checkWidth(declaration.range.msb, declaration.range.lsb, fieldPath) : 1;
  }
  const width = signal.kind === "constant" ? signal.bits.length : signal.kind === "repeat"
    ? signal.count * signalWidth(signal.item, declarations, `${fieldPath}.item`)
    : signal.items.reduce((sum, item, index) => sum + signalWidth(item, declarations, `${fieldPath}.items[${index}]`), 0);
  if (!Number.isSafeInteger(width) || width > PROVIDER_LIMITS.maxVectorWidth) fail(fieldPath, "connection width exceeds the supported budget");
  return width;
}

function freeze(value) {
  if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
