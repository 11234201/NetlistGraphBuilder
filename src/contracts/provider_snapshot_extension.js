import { PROVIDER_SCHEMAS, PROVIDER_LIMITS, normalizeProviderResult, normalizeProviderResponse, ProviderDtoError } from "./data_provider.js";
import { createSnapshotContractReader, normalizeCellMapping, ProviderSnapshotError, CELL_MAPPING_CHANGES, PROVIDER_SNAPSHOT_LIMITS } from "./provider_snapshot.js";

export const PROVIDER_SNAPSHOT_EXTENSION_PROTOCOL = "ngb-provider-snapshots/1.0";
export const PROVIDER_SNAPSHOT_EXTENSION_METHODS = Object.freeze(["design.listRevisions", "design.getRevisionMapping"]);
export const PROVIDER_SNAPSHOT_EXTENSION_LIMITS = Object.freeze({ maximumSnapshotsPerPage: 128, maximumDerivationSteps: 16 });
const text = (maxLength = PROVIDER_LIMITS.maxStringLength) => ({ type: "string", minLength: 1, maxLength });
const integer = (minimum = 1, maximum = Number.MAX_SAFE_INTEGER) => ({ type: "integer", minimum, maximum });
const array = (items, maxItems, minItems = 0) => ({ type: "array", items, maxItems, minItems });
const object = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const ref = name => ({ $ref: "#/$defs/" + name });
const nullable = value => ({ anyOf: [value, { type: "null" }] });
const path = array(text(), PROVIDER_LIMITS.maxOccurrenceDepth);
const scope = object({ designId: text(), sourceRevision: integer(), moduleName: text(), rootModuleName: text(), occurrencePath: path });
const cellRef = object({ kind: { const: "cell" }, canonicalId: text(), displayName: text(), escaped: { type: "boolean" },
  moduleName: text(), occurrencePath: path, signalSpan: { type: "null" } });
const mappingGroup = object({ id: text(PROVIDER_SNAPSHOT_LIMITS.maxGroupIdLength),
  from: array(ref("cellRef"), PROVIDER_SNAPSHOT_LIMITS.maxReferences), to: array(ref("cellRef"), PROVIDER_SNAPSHOT_LIMITS.maxReferences),
  change: { enum: CELL_MAPPING_CHANGES } }, ["id", "from", "to"]);
const mapping = object({ version: { const: 1 }, from: ref("scope"), to: ref("scope"), groups: array(ref("mappingGroup"), PROVIDER_SNAPSHOT_LIMITS.maxGroups) });
const params = {
  "design.listRevisions": object({ designId: text(), limit: integer(1, PROVIDER_SNAPSHOT_EXTENSION_LIMITS.maximumSnapshotsPerPage), cursor: nullable(text(4096)) }),
  "design.getRevisionMapping": object({ from: ref("scope"), to: ref("scope") })
};
const snapshot = object({ info: PROVIDER_SCHEMAS.results["design.getInfo"], sourcePass: text(256),
  derivation: array(text(256), PROVIDER_SNAPSHOT_EXTENSION_LIMITS.maximumDerivationSteps), rawProcessCount: integer(0) }, ["info"]);
const results = {
  "design.listRevisions": object({ protocol: { const: PROVIDER_SNAPSHOT_EXTENSION_PROTOCOL }, designId: text(), currentRevision: integer(),
    snapshots: array(ref("snapshot"), PROVIDER_SNAPSHOT_EXTENSION_LIMITS.maximumSnapshotsPerPage), truncated: { type: "boolean" }, nextCursor: nullable(text(4096)) }),
  "design.getRevisionMapping": object({ protocol: { const: PROVIDER_SNAPSHOT_EXTENSION_PROTOCOL }, mapping: ref("mapping") })
};
const requestId = { anyOf: [text(256), integer()] };
export const PROVIDER_SNAPSHOT_EXTENSION_SCHEMAS = freeze({ $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "urn:ngb:provider-snapshots:1.0", $defs: { scope, cellRef, mappingGroup, mapping, snapshot }, params, results,
  requests: Object.fromEntries(PROVIDER_SNAPSHOT_EXTENSION_METHODS.map(method => [method,
    object({ jsonrpc: { const: "2.0" }, id: requestId, method: { const: method }, params: params[method] })])),
  responses: Object.fromEntries(PROVIDER_SNAPSHOT_EXTENSION_METHODS.map(method => [method, { anyOf: [
    object({ jsonrpc: { const: "2.0" }, id: requestId, result: results[method] }),
    object({ jsonrpc: { const: "2.0" }, id: nullable(requestId), error: PROVIDER_SCHEMAS.$defs.error })
  ] }])) });

function methodCheck(method) {
  if (!PROVIDER_SNAPSHOT_EXTENSION_METHODS.includes(method)) throw new ProviderDtoError("$.method", "unsupported snapshot extension method");
}
function positive(read, value, path, minimum = 1, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) read.fail(path, "expected a bounded safe integer");
  return value;
}
function id(read, value, path, allowNull = false) {
  if (allowNull && value === null) return null;
  return typeof value === "string" ? read.text(value, path, 256) : positive(read, value, path);
}
function snapshotInfo(read, value, path) {
  const row = read.record(value, path, ["designId", "sourceRevision", "topModules", "moduleCount", "updatedAt"]);
  return normalizeProviderResult("design.getInfo", { designId: read.text(row.designId, path + ".designId"),
    sourceRevision: positive(read, row.sourceRevision, path + ".sourceRevision"),
    topModules: read.list(row.topModules, path + ".topModules", PROVIDER_LIMITS.maxObjects, read.text),
    moduleCount: positive(read, row.moduleCount, path + ".moduleCount"), updatedAt: read.text(row.updatedAt, path + ".updatedAt", 64) });
}

export function normalizeSnapshotExtensionParams(method, value, options = {}) {
  methodCheck(method);
  const read = createSnapshotContractReader(options); value = read.parseJson(value, "snapshot");
  if (method === "design.getRevisionMapping") {
    const row = read.record(value, "$.params", ["from", "to"]);
    const from = read.scope(row.from, "$.params.from"), to = read.scope(row.to, "$.params.to");
    if (from.designId !== to.designId) read.fail("$.params.to.designId", "mapping requires one design identity");
    return Object.freeze({ from, to });
  }
  const row = read.record(value, "$.params", ["designId", "limit", "cursor"]);
  return Object.freeze({ designId: read.text(row.designId, "$.params.designId"),
    limit: positive(read, row.limit, "$.params.limit", 1, PROVIDER_SNAPSHOT_EXTENSION_LIMITS.maximumSnapshotsPerPage),
    cursor: row.cursor === null ? null : read.text(row.cursor, "$.params.cursor", 4096) });
}

export function normalizeSnapshotExtensionResult(method, value, options = {}) {
  methodCheck(method);
  const read = createSnapshotContractReader(options); value = read.parseJson(value, "snapshot");
  const row = read.record(value, "$.result", method === "design.getRevisionMapping" ? ["protocol", "mapping"] :
    ["protocol", "designId", "currentRevision", "snapshots", "truncated", "nextCursor"]);
  if (row.protocol !== PROVIDER_SNAPSHOT_EXTENSION_PROTOCOL) read.fail("$.result.protocol", "unsupported snapshot extension protocol");
  if (method === "design.getRevisionMapping") {
    if (!row.mapping || typeof row.mapping !== "object") read.fail("$.result.mapping", "expected a mapping record");
    return Object.freeze({ protocol: PROVIDER_SNAPSHOT_EXTENSION_PROTOCOL, mapping: normalizeCellMapping(row.mapping, options) });
  }
  const designId = read.text(row.designId, "$.result.designId"), currentRevision = positive(read, row.currentRevision, "$.result.currentRevision"), seen = new Set();
  const snapshots = read.list(row.snapshots, "$.result.snapshots", PROVIDER_SNAPSHOT_EXTENSION_LIMITS.maximumSnapshotsPerPage, (value, path) => {
    const record = read.record(value, path, ["info"], ["sourcePass", "derivation", "rawProcessCount"]), info = snapshotInfo(read, record.info, path + ".info");
    if (info.designId !== designId || info.sourceRevision > currentRevision || seen.has(info.sourceRevision)) read.fail(path + ".info", "historical metadata belongs to another or duplicate revision");
    seen.add(info.sourceRevision);
    return Object.freeze({ info,
      ...(record.sourcePass !== undefined && { sourcePass: read.text(record.sourcePass, path + ".sourcePass", 256) }),
      ...(record.derivation !== undefined && { derivation: read.list(record.derivation, path + ".derivation", PROVIDER_SNAPSHOT_EXTENSION_LIMITS.maximumDerivationSteps,
        (value, path) => read.text(value, path, 256)) }),
      ...(record.rawProcessCount !== undefined && { rawProcessCount: positive(read, record.rawProcessCount, path + ".rawProcessCount", 0) }) });
  });
  if (typeof row.truncated !== "boolean" || row.truncated !== (row.nextCursor !== null)) read.fail("$.result.nextCursor", "pagination must provide a cursor exactly when more snapshots exist");
  return Object.freeze({ protocol: PROVIDER_SNAPSHOT_EXTENSION_PROTOCOL, designId, currentRevision, snapshots,
    truncated: row.truncated, nextCursor: row.nextCursor === null ? null : read.text(row.nextCursor, "$.result.nextCursor", 4096) });
}

export function normalizeSnapshotExtensionRequest(value, options = {}) {
  const read = createSnapshotContractReader(options), row = read.record(read.parseJson(value, "snapshot"), "$", ["jsonrpc", "id", "method", "params"]);
  if (row.jsonrpc !== "2.0") read.fail("$.jsonrpc", "expected JSON-RPC 2.0");
  methodCheck(row.method);
  return Object.freeze({ jsonrpc: "2.0", id: id(read, row.id, "$.id"), method: row.method,
    params: normalizeSnapshotExtensionParams(row.method, row.params, options) });
}
export function normalizeSnapshotExtensionResponse(method, value, options = {}) {
  methodCheck(method);
  const read = createSnapshotContractReader(options), row = read.record(read.parseJson(value, "snapshot"), "$", ["jsonrpc", "id"], ["result", "error"]);
  if (row.jsonrpc !== "2.0" || Object.hasOwn(row, "result") === Object.hasOwn(row, "error")) read.fail("$", "expected one JSON-RPC result or error");
  if (Object.hasOwn(row, "error")) return normalizeProviderResponse("design.getInfo", { jsonrpc: "2.0", id: id(read, row.id, "$.id", true), error: row.error });
  return Object.freeze({ jsonrpc: "2.0", id: id(read, row.id, "$.id"), result: normalizeSnapshotExtensionResult(method, row.result, options) });
}

export function validateSnapshotExtensionScope(method, params, result) {
  if (method === "design.listRevisions") {
    if (result.designId !== params.designId || result.snapshots.length > params.limit)
      throw new ProviderDtoError("$.result.snapshots", "snapshot catalogue does not match the requested design or page budget");
  } else if (JSON.stringify(result.mapping.from) !== JSON.stringify(params.from) || JSON.stringify(result.mapping.to) !== JSON.stringify(params.to))
    throw new ProviderDtoError("$.result.mapping", "mapping belongs to different snapshot scopes");
}

export const PROVIDER_SNAPSHOT_EXTENSION_CODEC = Object.freeze({ methods: PROVIDER_SNAPSHOT_EXTENSION_METHODS,
  schemas: PROVIDER_SNAPSHOT_EXTENSION_SCHEMAS, normalizeParams: normalizeSnapshotExtensionParams,
  normalizeResponse: normalizeSnapshotExtensionResponse, validateScope: validateSnapshotExtensionScope,
  isDtoError: error => error instanceof ProviderSnapshotError || error instanceof ProviderDtoError,
  recoverableMethods: Object.freeze(["design.getRevisionMapping"]) });

function freeze(value, seen = new WeakSet()) {
  if (!value || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value); Object.values(value).forEach(item => freeze(item, seen)); return Object.freeze(value);
}
