import { registerDiagnosticErrorSnapshot } from "../foundation/log_details.js";

export const CELL_MAPPING_VERSION = 1;
export const CELL_MAPPING_CHANGES = Object.freeze(["added", "removed", "replaced", "rewired", "restructured"]);
export const PROVIDER_SNAPSHOT_LIMITS = Object.freeze({ maxGroups: 200000, maxReferences: 200000,
  maxValues: 2000000, maxStringLength: 65536, maxGroupIdLength: 256,
  maxTotalCharacters: 8 * 1024 * 1024, maxJsonBytes: 32 * 1024 * 1024, maxOccurrenceDepth: 64 });

export class ProviderSnapshotError extends Error {
  constructor(path, reason, options = {}) {
    super(`Invalid snapshot mapping at ${path}: ${reason}`, options);
    this.name = "ProviderSnapshotError"; this.code = "compare.mapping-invalid";
    this.path = path;
    this.diagnostic = Object.freeze({ code: this.code, fieldPath: path, reason });
  }
}

// Fixed-depth closed records deliberately do not accept executable accessors,
// class instances, sparse arrays, unknown fields or prototype pollution keys.
export function createSnapshotContractReader(options = {}) {
  const limits = { ...PROVIDER_SNAPSHOT_LIMITS };
  let values = 0, characters = 0, references = 0;
  const fail = (path, reason, cause) => { throw new ProviderSnapshotError(path, reason, cause === undefined ? {} : { cause }); };
  const isArray = (value, path) => {
    try { return Array.isArray(value); } catch (error) { fail(path, "array shape cannot be inspected", error); }
  };
  function record(value, path, required, optional = []) {
    if (++values > limits.maxValues) fail(path, "value budget exceeded");
    let prototype, keys;
    try { prototype = value && Object.getPrototypeOf(value); keys = value && Reflect.ownKeys(value); }
    catch (error) { fail(path, "record cannot be inspected", error); }
    if (!value || typeof value !== "object" || isArray(value, path) || prototype !== Object.prototype && prototype !== null)
      fail(path, "expected a plain record");
    const allowed = new Set([...required, ...optional]), result = {};
    for (const key of keys) {
      if (typeof key !== "string" || !allowed.has(key)) fail(path + ".[unknown]", "unknown field");
      let descriptor; try { descriptor = Object.getOwnPropertyDescriptor(value, key); }
      catch (error) { fail(path + "." + key, "field cannot be inspected", error); }
      if (!descriptor || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable || descriptor.value === undefined)
        fail(path + "." + key, "expected an enumerable JSON data field");
      result[key] = descriptor.value;
    }
    for (const key of required) if (!Object.hasOwn(result, key)) fail(path + "." + key, "required field is missing");
    return result;
  }
  function list(value, path, maximum, normalize) {
    if (++values > limits.maxValues) fail(path, "value budget exceeded");
    if (!isArray(value, path)) fail(path, "expected a dense array");
    let length, prototype, keys;
    try { length = Object.getOwnPropertyDescriptor(value, "length")?.value; prototype = Object.getPrototypeOf(value); }
    catch (error) { fail(path, "array cannot be inspected", error); }
    if (prototype !== Array.prototype || !Number.isSafeInteger(length) || length > maximum)
      fail(path, "array budget or dense data shape is invalid");
    try { keys = Reflect.ownKeys(value); } catch (error) { fail(path, "array cannot be inspected", error); }
    if (keys.length !== length + 1 ||
        keys.some(key => typeof key !== "string" || key !== "length" && !/^(0|[1-9][0-9]*)$/.test(key)))
      fail(path, "array budget or dense data shape is invalid");
    const result = [];
    for (let index = 0; index < length; index++) {
      let descriptor; try { descriptor = Object.getOwnPropertyDescriptor(value, String(index)); }
      catch (error) { fail(`${path}[${index}]`, "array item cannot be inspected", error); }
      if (!descriptor || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable) fail(`${path}[${index}]`, "expected a data item");
      result.push(normalize(descriptor.value, `${path}[${index}]`));
    }
    return Object.freeze(result);
  }
  function text(value, path, maximum = limits.maxStringLength) {
    maximum = Math.min(maximum, limits.maxStringLength);
    if (++values > limits.maxValues) fail(path, "value budget exceeded");
    if (typeof value !== "string" || !value || value.length > maximum) fail(path, "expected a bounded nonempty string");
    if ((characters += value.length) > limits.maxTotalCharacters) fail(path, "text budget exceeded");
    return value;
  }
  function scope(value, path) {
    const row = record(value, path, ["designId", "sourceRevision", "moduleName", "rootModuleName", "occurrencePath"]);
    if (!Number.isSafeInteger(row.sourceRevision) || row.sourceRevision < 1) fail(path + ".sourceRevision", "expected a positive safe revision");
    return Object.freeze({ designId: text(row.designId, path + ".designId"), sourceRevision: row.sourceRevision,
      moduleName: text(row.moduleName, path + ".moduleName"), rootModuleName: text(row.rootModuleName, path + ".rootModuleName"),
      occurrencePath: list(row.occurrencePath, path + ".occurrencePath", limits.maxOccurrenceDepth, text) });
  }
  function cellRef(value, path) {
    if (++references > limits.maxReferences) fail(path, "shared reference budget exceeded");
    const row = record(value, path, ["kind", "canonicalId", "displayName", "escaped", "moduleName", "occurrencePath", "signalSpan"]);
    if (row.kind !== "cell" || typeof row.escaped !== "boolean" || row.signalSpan !== null)
      fail(path, "expected a whole canonical cell identity");
    return Object.freeze({ kind: "cell", canonicalId: text(row.canonicalId, path + ".canonicalId"),
      displayName: text(row.displayName, path + ".displayName"), escaped: row.escaped,
      moduleName: text(row.moduleName, path + ".moduleName"),
      occurrencePath: list(row.occurrencePath, path + ".occurrencePath", limits.maxOccurrenceDepth, text), signalSpan: null });
  }
  const configuration = record(options || {}, "$.options", [], ["limits"]);
  if (configuration.limits !== undefined) {
    const overrides = record(configuration.limits, "$.options.limits", [], Object.keys(limits));
    for (const [key, value] of Object.entries(overrides)) {
      if (!Number.isSafeInteger(value) || value < 1 || value > limits[key]) fail("$.options.limits." + key, "consumer limits cannot exceed public limits");
      limits[key] = value;
    }
  }
  values = 0;
  function parseJson(value, kind = "mapping") {
    if (typeof value !== "string") return value;
    if (value.length > limits.maxJsonBytes || new TextEncoder().encode(value).byteLength > limits.maxJsonBytes) fail("$", "JSON byte budget exceeded");
    const snapshot = kind === "snapshot", safeStack = new Error(snapshot ? "Snapshot JSON parsing failed" : "Mapping JSON parsing failed").stack;
    try { return JSON.parse(value); }
    catch (error) {
      registerDiagnosticErrorSnapshot(error, { name: "SyntaxError", code: snapshot ? "compare.snapshot-json-invalid" : "compare.mapping-json-invalid",
        message: snapshot ? "Invalid snapshot JSON" : "Invalid mapping JSON", stack: safeStack });
      fail("$", snapshot ? "invalid snapshot JSON" : "invalid mapping JSON", error);
    }
  }
  return { limits, fail, record, list, text, scope, cellRef, parseJson };
}

export function normalizeSnapshotScope(value, options = {}) { return createSnapshotContractReader(options).scope(value, "$.scope"); }

export function normalizeCellMapping(value, options = {}) {
  const read = createSnapshotContractReader(options);
  value = read.parseJson(value);
  const row = read.record(value, "$", ["version", "from", "to", "groups"]);
  if (row.version !== CELL_MAPPING_VERSION) read.fail("$.version", "unsupported mapping version");
  return Object.freeze({ version: CELL_MAPPING_VERSION, from: read.scope(row.from, "$.from"), to: read.scope(row.to, "$.to"),
    groups: read.list(row.groups, "$.groups", read.limits.maxGroups, (value, path) => {
      const group = read.record(value, path, ["id", "from", "to"], ["change"]);
      if (group.change !== undefined && !CELL_MAPPING_CHANGES.includes(group.change)) read.fail(path + ".change", "unknown structural change class");
      return Object.freeze({ id: read.text(group.id, path + ".id", read.limits.maxGroupIdLength),
        from: read.list(group.from, path + ".from", read.limits.maxReferences, read.cellRef),
        to: read.list(group.to, path + ".to", read.limits.maxReferences, read.cellRef),
        ...(group.change !== undefined && { change: group.change }) });
    }) });
}
