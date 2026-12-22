import { LIBERTY_LIMITS } from "../../contracts/liberty.js";
import { adoptWorkerSnapshot } from "../../foundation/immutable_snapshot.js";
import { createFileIrReader } from "../../foundation/file_ir_frames.js";
import { isLibertyAttribute } from "../../parser/liberty_statements.js";

const record = value => value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
const count = (number, limit) => Number.isSafeInteger(number) && number >= 0 && number <= limit;
const fields = names => {
  const allowed = new Set(names.split(" "));
  return value => record(value) && Object.keys(value).every(key => allowed.has(key));
};
const modelFields = fields("kind version sourceName sizeBytes libraries cells diagnostics cellCount sourceProjection");
const projectionFields = fields("kind fileName rawBytes expandedBytes retainedBytes");
const libraryFields = fields("name attributes span");
const cellFields = fields("name displayName libraryName sourceName pins powerPins buses sequential logic span");
const pinFields = fields("name displayName direction function threeState clock span");
const powerFields = fields("name type span");
const positionFields = fields("offset line column");
const spanFields = fields("start end");
const diagnosticFields = fields("code severity message cellName sourceName span");
const busFields = fields("name from to members");
const sequentialFields = fields("type args attributes");
const simpleFields = fields("kind status");
const muxFields = fields("kind status selectPin");
const unsupportedFields = fields("kind status reason");
const legacyFields = fields("kind status legacyKind legacyStatus");
const progressFields = fields("phase bytes retainedBytes");
const warnings = new Set(["invalid-direction", "unsupported-bundle", "unsupported-function"]);
const sequentialTypes = new Set(["ff", "latch", "ff_bank", "latch_bank"]);
const simpleGates = new Set(["buf", "inv", "and", "nand", "or", "nor", "xor", "xnor"]);
const compoundGates = new Set(["ao", "oa", "aoi", "oai"]);
const directions = new Set(["input", "output", "inout", "internal", "unknown"]);
const optionalText = value => value === null || typeof value === "string";
const text = value => typeof value === "string" && value.length > 0;
const attributes = value => record(value) && Object.keys(value).every(key =>
  isLibertyAttribute(key) && typeof value[key] === "string");

function invalid(part) {
  throw Object.assign(new TypeError(`Invalid remote Liberty ${part}`), { code: "liberty.invalid-model" });
}

function position(point, size) {
  return positionFields(point) && count(point.offset, size) &&
    Number.isSafeInteger(point.line) && count(point.line - 1, point.offset) &&
    Number.isSafeInteger(point.column) && count(point.column - 1, point.offset + 1 - point.line);
}

function span(value, size, parent) {
  if (!spanFields(value) || !position(value.start, size) || !position(value.end, size)) return false;
  const { start, end } = value;
  const length = end.offset - start.offset, lines = end.line - start.line;
  return length > 0 && lines >= 0 &&
    (lines ? length >= lines + end.column - 1 : length === end.column - start.column) &&
    (!parent || (start.offset >= parent.start.offset && end.offset <= parent.end.offset));
}

// The model builder retains the original blackbox classification for
// descriptive and compound kinds. Check the allowed pairs without re-parsing
// the function or performing inference on the page.
function validLogic({ logic, pins, sequential }) {
  if (!record(logic)) return false;
  const { kind, status } = logic;
  const legacy = (original = status) => legacyFields(logic) && logic.legacyKind === "blackbox" &&
    logic.legacyStatus === original;
  switch (status) {
    case "recognized":
      if (simpleGates.has(kind)) return simpleFields(logic);
      if (compoundGates.has(kind)) return legacy("complex");
      return kind === "mux" && muxFields(logic) && text(logic.selectPin) &&
        Object.hasOwn(pins, logic.selectPin) && pins[logic.selectPin].direction === "input";
    case "unsupported":
      return kind === "blackbox" && unsupportedFields(logic) && text(logic.reason);
    case "unsupported-bundle": return kind === "blackbox" && simpleFields(logic);
    case "interface-only": return kind === "blackbox" ? simpleFields(logic) : kind === "multi-output" && legacy();
    case "three-state-or-inout": return kind === "tri-state" && legacy();
    case "complex":
    case "constant": return kind === status && legacy();
    case "sequential":
      if (kind === "dff") return simpleFields(logic) && sequential.length === 1 && sequential[0].type === "ff";
      return sequential.length > 0 && (kind === "latch" || kind === "sequential") && legacy();
    default: return false;
  }
}

function* validateGroups(cell, library) {
  let work = 0;
  const used = new Set();
  const naming = library.attributes.bus_naming_style || "%s[%d]";
  if (cell.buses.length && !/^%s[^%]*%d[^%]*$/.test(naming)) invalid("bus naming");
  for (const bus of cell.buses) {
    if (!busFields(bus) || !text(bus.name) || !Object.hasOwn(cell.pins, bus.name) || used.has(bus.name) ||
        !Number.isSafeInteger(bus.from) || !Number.isSafeInteger(bus.to) || !Array.isArray(bus.members) ||
        bus.members.length !== Math.abs(bus.from - bus.to) + 1) invalid("bus");
    used.add(bus.name);
    const pin = cell.pins[bus.name];
    let clock = true, bit = bus.from;
    for (const name of bus.members) {
      if (!text(name) || !Object.hasOwn(cell.pins, name) || used.has(name) ||
          name !== naming.replace(/%[sd]/g, key => key === "%s" ? bus.name : String(bit)) ||
          cell.pins[name].direction !== pin.direction) invalid("bus member");
      used.add(name);
      clock &&= cell.pins[name].clock;
      bit += bus.from <= bus.to ? 1 : -1;
      if (++work % 256 === 0) yield;
    }
    if (pin.clock !== clock || pin.function !== null || pin.threeState !== null) invalid("aggregate pin");
  }
  for (const group of cell.sequential) {
    if (!sequentialFields(group) || !sequentialTypes.has(group.type) ||
        !attributes(group.attributes) || !Array.isArray(group.args)) invalid("sequential group");
    for (const arg of group.args) {
      if (typeof arg !== "string") invalid("sequential argument");
      if (++work % 256 === 0) yield;
    }
    if (++work % 256 === 0) yield;
  }
}

// Check the attachment identity and interface before publishing to this page.
function* validateModel(model, source, name) {
  const extracted = source.compressed || source.size > LIBERTY_LIMITS.maxBytes;
  const sourceName = extracted ? `${name} [interface]` : name;
  if (!modelFields(model) || model.kind !== "liberty-library" || model.version !== 1 ||
      model.sourceName !== sourceName || !count(model.sizeBytes, LIBERTY_LIMITS.maxBytes) ||
      !Array.isArray(model.libraries) || !model.libraries.length || !model.cells || Object.getPrototypeOf(model.cells) !== null ||
      !count(model.cellCount, LIBERTY_LIMITS.maxCells) || !Array.isArray(model.diagnostics) ||
      model.diagnostics.length > LIBERTY_LIMITS.maxDiagnostics) invalid("model");
  const projection = model.sourceProjection;
  if (extracted ? !projectionFields(projection) || projection.kind !== "interface" || projection.fileName !== name ||
      projection.rawBytes !== source.size || projection.retainedBytes !== model.sizeBytes ||
      !count(projection.expandedBytes, LIBERTY_LIMITS.maxSourceBytes) ||
      (!source.compressed && projection.expandedBytes !== source.size) : Object.hasOwn(model, "sourceProjection"))
    invalid("source projection");

  const libraries = new Map();
  for (const library of model.libraries) {
    if (!libraryFields(library) || !attributes(library.attributes) || !text(library.name) ||
        libraries.has(library.name) || !span(library.span, model.sizeBytes)) invalid("library");
    libraries.set(library.name, library);
    yield;
  }
  const keys = Object.keys(model.cells);
  if (keys.length !== model.cellCount) invalid("cell count");
  for (const key of keys) {
    const cell = model.cells[key];
    if (!key || !cellFields(cell) || cell.name !== key || cell.displayName !== key ||
        cell.sourceName !== sourceName || !libraries.has(cell.libraryName) ||
        !record(cell.pins) || !record(cell.powerPins) || cell.pins === cell.powerPins ||
        !Array.isArray(cell.buses) || !Array.isArray(cell.sequential) ||
        !span(cell.span, model.sizeBytes, libraries.get(cell.libraryName).span)) invalid("cell");
    let pins = 0;
    for (const group of [cell.pins, cell.powerPins]) {
      for (const pin of Object.keys(group)) {
        const entry = group[pin];
        if (++pins > LIBERTY_LIMITS.maxPinsPerCell || !pin || entry?.name !== pin ||
            !span(entry.span, model.sizeBytes, cell.span)) invalid("pin");
        if (group === cell.pins) {
          if (!pinFields(entry) || entry.displayName !== pin || !directions.has(entry.direction) ||
              typeof entry.clock !== "boolean" || !optionalText(entry.function) || !optionalText(entry.threeState))
            invalid("pin");
        } else if (!powerFields(entry) || Object.hasOwn(cell.pins, pin) || !text(entry.type))
          invalid("power pin");
        if (pins % 256 === 0) yield;
      }
    }
    if (cell.buses.length || cell.sequential.length) yield* validateGroups(cell, libraries.get(cell.libraryName));
    if (!validLogic(cell)) invalid("logic");
    yield;
  }
  for (const item of model.diagnostics) {
    if (!diagnosticFields(item) || item.sourceName !== sourceName || !warnings.has(item.code) ||
        item.severity !== "warning" || !text(item.message) || !text(item.cellName) ||
        !Object.hasOwn(model.cells, item.cellName) ||
        !span(item.span, model.sizeBytes, model.cells[item.cellName].span)) invalid("diagnostic");
    yield;
  }
}

export async function readRemoteLibertyModel(source, { name = "library.lib", signal, onProgress, execute }) {
  if (!count(source.size, LIBERTY_LIMITS.maxSourceBytes)) invalid("source size");
  if (source.model) {
    await execute(validateModel(source.model, source, name), { signal });
    return adoptWorkerSnapshot(source.model, {signal});
  }
  const read = createFileIrReader({ id: source.id, kind: "liberty" });
  for (let index = 0; ; ) {
    signal.throwIfAborted();
    const packet = await source.readFrame(index, signal);
    signal.throwIfAborted();
    if (packet?.pending === true) {
      const progress = packet.progress;
      if (packet.frame || !progressFields(progress) || !["read", "parse"].includes(progress.phase) ||
          (Object.hasOwn(progress, "bytes") && !count(progress.bytes, LIBERTY_LIMITS.maxSourceBytes)) ||
          (Object.hasOwn(progress, "retainedBytes") && !count(progress.retainedBytes, LIBERTY_LIMITS.maxBytes)))
        invalid("progress");
      onProgress?.(progress);
      continue;
    }
    const model = read(packet?.frame);
    if (index++ === 0) onProgress?.({ phase: "transfer", detail: "Receiving Liberty model" });
    if (!packet.frame.done) continue;
    onProgress?.({ phase: "prepare", detail: "Preparing Liberty model" });
    await execute(validateModel(model, source, name), { signal });
    return adoptWorkerSnapshot(model, { signal });
  }
}
