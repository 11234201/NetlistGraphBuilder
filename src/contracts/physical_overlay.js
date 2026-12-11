// Independent, read-only extension contract. No Provider, layout, render or DOM
// dependency; an eventual operation owner reports the original thrown error.
export const PHYSICAL_OVERLAY_VERSION = 1;
export const PHYSICAL_OVERLAY_LIMITS = Object.freeze({ maxObjects: 100000, maxBins: 16384, maxValues: 1000000,
  maxStringLength: 4096, maxTotalCharacters: 2 * 1024 * 1024, maxOccurrenceDepth: 64 });
const maximumMagnitude = Number.MAX_SAFE_INTEGER;

export class PhysicalOverlayError extends Error {
  constructor(path, reason, options = {}) {
    super(`Invalid physical overlay at ${path}: ${reason}`, options);
    this.name = "PhysicalOverlayError";
    this.code = "physical.overlay-invalid";
    this.path = path;
    this.diagnostic = Object.freeze({ code: this.code, fieldPath: path, reason });
  }
}

// Closed, fixed-depth records avoid an additional general JSON/Schema engine.
// Limits may be lowered for a consumer, never raised above the public contract.
export function normalizePhysicalOverlay(value, options = {}) {
  const limits = { ...PHYSICAL_OVERLAY_LIMITS };
  let values = 0, characters = 0, objects = 0, bins = 0;
  const fail = (path, reason, cause) => { throw new PhysicalOverlayError(path, reason, cause === undefined ? {} : { cause }); };
  const spend = path => { if (++values > limits.maxValues) fail(path, "value budget exceeded"); };
  function isArray(input, path) {
    try { return Array.isArray(input); } catch (cause) { fail(path, "value cannot be inspected", cause); }
  }
  function record(input, path, required, optional = []) {
    spend(path);
    if (!input || typeof input !== "object" || isArray(input, path)) fail(path, "expected a plain record");
    let prototype, keys;
    try { prototype = Object.getPrototypeOf(input); keys = Reflect.ownKeys(input); }
    catch (cause) { fail(path, "record cannot be inspected", cause); }
    if (prototype !== Object.prototype && prototype !== null) fail(path, "expected an ordinary or null-prototype record");
    const allowed = new Set([...required, ...optional]), result = {};
    for (const key of keys) {
      if (typeof key !== "string") fail(path, "symbol properties are not JSON fields");
      if (!allowed.has(key)) fail(`${path}.${safeField(key)}`, "unknown field");
      let descriptor;
      try { descriptor = Object.getOwnPropertyDescriptor(input, key); }
      catch (cause) { fail(`${path}.${key}`, "field cannot be inspected", cause); }
      if (!descriptor || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable) fail(`${path}.${key}`, "expected an enumerable data field");
      if (descriptor.value === undefined) fail(`${path}.${key}`, "undefined is not a JSON value");
      result[key] = descriptor.value;
    }
    for (const key of required) if (!Object.hasOwn(result, key)) fail(`${path}.${key}`, "required field is missing");
    return result;
  }
  function list(input, path, maximum, normalize) {
    spend(path);
    if (!isArray(input, path)) fail(path, "expected a dense JSON array");
    let length, prototype, keys;
    try { length = Object.getOwnPropertyDescriptor(input, "length")?.value; prototype = Object.getPrototypeOf(input); }
    catch (cause) { fail(path, "array cannot be inspected", cause); }
    if (prototype !== Array.prototype || !Number.isSafeInteger(length) || length > maximum) fail(path, "array budget or prototype is invalid");
    try { keys = Reflect.ownKeys(input); } catch (cause) { fail(path, "array cannot be inspected", cause); }
    if (keys.length !== length + 1 || keys.some(key => typeof key !== "string" || key !== "length" && !/^(0|[1-9]\d*)$/.test(key)))
      fail(path, "expected a dense array without extra properties");
    const result = [];
    for (let index = 0; index < length; index++) {
      const field = `${path}[${index}]`;
      let descriptor;
      try { descriptor = Object.getOwnPropertyDescriptor(input, String(index)); }
      catch (cause) { fail(field, "array item cannot be inspected", cause); }
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) fail(field, "expected an enumerable data item");
      result.push(normalize(descriptor.value, field));
    }
    return Object.freeze(result);
  }
  function text(input, path) {
    spend(path);
    if (typeof input !== "string" || !input || input.length > limits.maxStringLength) fail(path, "expected a bounded nonempty string");
    textBudget(input, path);
    return input;
  }
  function textBudget(input, path) {
    if (input.length > limits.maxStringLength) fail(path, "string budget exceeded");
    characters += input.length;
    if (characters > limits.maxTotalCharacters) fail(path, "text budget exceeded");
  }
  function number(input, path, minimum = -maximumMagnitude, maximum = maximumMagnitude, integer = false) {
    spend(path);
    if (typeof input !== "number" || !Number.isFinite(input) || input < minimum || input > maximum || integer && !Number.isSafeInteger(input))
      fail(path, "expected a finite number in the declared range");
    return Object.is(input, -0) ? 0 : input;
  }
  function choice(input, path, options) {
    spend(path);
    if (!options.includes(input)) fail(path, "unsupported value");
    if (typeof input === "string") textBudget(input, path);
    return input;
  }
  function point(input, path, integer) {
    const row = record(input, path, ["x", "y"]);
    return Object.freeze({ x: number(row.x, path + ".x", undefined, undefined, integer), y: number(row.y, path + ".y", undefined, undefined, integer) });
  }
  function rectangle(input, path, integer, frame = null, positive = false) {
    const row = record(input, path, ["x", "y", "width", "height"]), position = point({ x: row.x, y: row.y }, path, integer);
    const width = number(row.width, path + ".width", 0, undefined, integer), height = number(row.height, path + ".height", 0, undefined, integer);
    if (positive && (width === 0 || height === 0)) fail(path, "metric bins require a positive area");
    if (Math.abs(position.x + width) > maximumMagnitude || Math.abs(position.y + height) > maximumMagnitude)
      fail(path, "rectangle endpoint exceeds the coordinate range");
    if (frame && (position.x < frame.x || position.y < frame.y || position.x + width > frame.x + frame.width || position.y + height > frame.y + frame.height))
      fail(path, "rectangle is outside the declared coordinate frame bounds");
    return Object.freeze({ ...position, width, height });
  }
  function objectRef(input, path, kinds) {
    const row = record(input, path, ["kind", "moduleName", "occurrencePath", "canonicalId", "displayName", "escaped"], ["terminalId"]);
    const result = { kind: choice(row.kind, path + ".kind", kinds), moduleName: text(row.moduleName, path + ".moduleName"),
      occurrencePath: list(row.occurrencePath, path + ".occurrencePath", limits.maxOccurrenceDepth, text),
      canonicalId: text(row.canonicalId, path + ".canonicalId"), displayName: text(row.displayName, path + ".displayName"),
      escaped: choice(row.escaped, path + ".escaped", [true, false]) };
    if (row.terminalId !== undefined) result.terminalId = text(row.terminalId, path + ".terminalId");
    if (result.kind === "pin" && !result.terminalId) fail(path + ".terminalId", "pin coordinates require the exact formal pin identity");
    if (result.kind !== "pin" && result.terminalId !== undefined) fail(path + ".terminalId", "terminal identity is only valid for a pin");
    return Object.freeze(result);
  }
  function unique(rows, path, key) {
    const seen = new Set();
    rows.forEach((row, index) => {
      const identity = key(row);
      if (seen.has(identity)) fail(`${path}[${index}]`, "duplicate canonical identity");
      seen.add(identity);
    });
    return rows;
  }
  const config = record(options, "$.options", [], ["limits"]);
  const requested = config.limits === undefined ? {} : record(config.limits, "$.limits", [], Object.keys(limits));
  for (const [key, limit] of Object.entries(requested)) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > limits[key]) fail("$.limits." + key, "expected a positive consumer budget within the public limit");
    limits[key] = limit;
  }
  // Configuration validation must not consume the payload's resource budget.
  values = 0;
  const root = record(value, "$", ["version", "kind", "designId", "sourceRevision", "overlayId", "rootModuleName",
    "coordinateFrame", "placements", "wirelengths", "congestion", "density"]);
  choice(root.version, "$.version", [PHYSICAL_OVERLAY_VERSION]); choice(root.kind, "$.kind", ["physical-overlay"]);
  const identity = { version: PHYSICAL_OVERLAY_VERSION, kind: "physical-overlay", designId: text(root.designId, "$.designId"),
    sourceRevision: number(root.sourceRevision, "$.sourceRevision", 1, undefined, true), overlayId: text(root.overlayId, "$.overlayId"),
    rootModuleName: text(root.rootModuleName, "$.rootModuleName") };
  const frame = record(root.coordinateFrame, "$.coordinateFrame", ["version", "id", "space", "unit", "origin", "xDirection", "yDirection", "bounds"], ["dbuPerMicron"]);
  choice(frame.version, "$.coordinateFrame.version", [1]); choice(frame.space, "$.coordinateFrame.space", ["physical-design"]);
  const unit = choice(frame.unit, "$.coordinateFrame.unit", ["um", "nm", "dbu"]), integer = unit === "dbu";
  const coordinateFrame = { version: 1, id: text(frame.id, "$.coordinateFrame.id"), space: "physical-design", unit,
    origin: point(frame.origin, "$.coordinateFrame.origin", integer),
    xDirection: choice(frame.xDirection, "$.coordinateFrame.xDirection", ["right"]),
    yDirection: choice(frame.yDirection, "$.coordinateFrame.yDirection", ["up", "down"]),
    bounds: rectangle(frame.bounds, "$.coordinateFrame.bounds", integer, null, true) };
  if (integer) coordinateFrame.dbuPerMicron = number(frame.dbuPerMicron, "$.coordinateFrame.dbuPerMicron", 1, undefined, true);
  else if (frame.dbuPerMicron !== undefined) fail("$.coordinateFrame.dbuPerMicron", "DBU scale is only valid for DBU coordinates");
  for (const [axis, extent] of [["x", "width"], ["y", "height"]]) {
    const start = coordinateFrame.origin[axis] + coordinateFrame.bounds[axis];
    if (Math.abs(start) > maximumMagnitude || Math.abs(start + coordinateFrame.bounds[extent]) > maximumMagnitude)
      fail("$.coordinateFrame.bounds", "frame origin and bounds exceed the coordinate range");
  }
  const objectKey = row => JSON.stringify([row.objectRef.kind, row.objectRef.moduleName, row.objectRef.occurrencePath,
    row.objectRef.canonicalId, row.objectRef.terminalId || null]);
  const placements = unique(list(root.placements, "$.placements", limits.maxObjects, (input, path) => {
    if (++objects > limits.maxObjects) fail(path, "shared object budget exceeded");
    const row = record(input, path, ["objectRef", "bounds"], ["orientation"]);
    return Object.freeze({ objectRef: objectRef(row.objectRef, path + ".objectRef", ["cell", "port", "pin"]),
      bounds: rectangle(row.bounds, path + ".bounds", integer, coordinateFrame.bounds),
      ...(row.orientation !== undefined ? { orientation: choice(row.orientation, path + ".orientation", ["N", "S", "E", "W", "FN", "FS", "FE", "FW"]) } : {}) });
  }), "$.placements", objectKey);
  const wirelengths = unique(list(root.wirelengths, "$.wirelengths", limits.maxObjects, (input, path) => {
    if (++objects > limits.maxObjects) fail(path, "shared object budget exceeded");
    const row = record(input, path, ["objectRef", "estimatedWirelength", "method"]);
    return Object.freeze({ objectRef: objectRef(row.objectRef, path + ".objectRef", ["net"]),
      estimatedWirelength: number(row.estimatedWirelength, path + ".estimatedWirelength", 0),
      method: choice(row.method, path + ".method", ["hpwl", "steiner-estimate", "route-estimate"]) });
  }), "$.wirelengths", objectKey);
  function metricRows(input, path, field, maximum) {
    return unique(list(input, path, limits.maxBins, (input, path) => {
      if (++bins > limits.maxBins) fail(path, "shared bin budget exceeded");
      const row = record(input, path, ["binId", "bounds", field, ...(field === "utilization" ? ["layer"] : [])]);
      return Object.freeze({ binId: text(row.binId, path + ".binId"), bounds: rectangle(row.bounds, path + ".bounds", integer, coordinateFrame.bounds, true),
        [field]: number(row[field], path + "." + field, 0, maximum),
        ...(field === "utilization" ? { layer: row.layer === null ? null : text(row.layer, path + ".layer") } : {}) });
    }), path, row => row.binId);
  }
  return Object.freeze({ ...identity, coordinateFrame: Object.freeze(coordinateFrame), placements, wirelengths,
    congestion: metricRows(root.congestion, "$.congestion", "utilization", maximumMagnitude),
    density: metricRows(root.density, "$.density", "fraction", 1) });
}

// Unknown keys never carry source text into diagnostics, even if an attacker
// chooses an extremely long field name. Known schema paths remain exact.
function safeField(key) { return ["__proto__", "constructor", "prototype", "toJSON"].includes(key) ? key : "[unknown]"; }
