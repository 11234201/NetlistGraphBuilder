import { normalizeOperatorProfileConfig } from "./operator_profiles.js";

export const CELL_CONFIG_KIND = "netlist-cell-config";
export const CELL_CONFIG_VERSION = 1;
export const CELL_CONFIG_STORAGE_KEY = "netlistGraphBuilder.cellConfig.v1";
export const CELL_CONFIG_GATE_KINDS = Object.freeze(["AUTO", "AND", "OR", "MUX", "INV", "NAND", "NOR", "XOR", "XNOR", "BUF",
  "AO", "OA", "AOI", "OAI", "FA", "HA", "ADDER", "EQ", "LOGIC_NOT", "REGISTER", "LATCH", "SEQUENTIAL", "CLOCK-GATE",
  "TRI-STATE", "CONSTANT", "MULTI-OUTPUT", "COMPLEX", "PHYSICAL", "MACRO", "BLACKBOX"]);
export const CELL_CONFIG_PIN_DIRECTIONS = Object.freeze(["input", "output", "inout", "unknown"]);

const GATE_KIND_SET = new Set(CELL_CONFIG_GATE_KINDS);
const DIRECTION_SET = new Set(CELL_CONFIG_PIN_DIRECTIONS);
const TOP_LEVEL_KEYS = new Set(["kind", "version", "cells", "operatorProfiles"]);
const CELL_KEYS = new Set(["displayName", "gateKind", "pins"]);

export function createEmptyCellConfig() {
  return { kind: CELL_CONFIG_KIND, version: CELL_CONFIG_VERSION, cells: {} };
}

export function parseCellConfig(value) {
  const input = typeof value === "string" ? JSON.parse(value) : value;
  assertPlainObject(input, "Cell Config");
  rejectUnknownKeys(input, TOP_LEVEL_KEYS, "Cell Config");
  if (input.kind !== CELL_CONFIG_KIND) throw new Error(`Cell Config kind must be ${CELL_CONFIG_KIND}`);
  if (input.version !== CELL_CONFIG_VERSION) throw new Error("Unsupported Cell Config version, expected version 1");
  assertPlainObject(input.cells, "Cell Config cells");
  const cells = {};
  // The diagnostics also cross the server connection. Never interpolate
  // untrusted JSON keys or rejected field values into an error message.
  for (const [cellIndex, rawType] of Object.keys(input.cells).sort().entries()) {
    const label = `Cell Config cell #${cellIndex + 1} (sorted by name)`;
    const type = canonicalCellType(rawType);
    if (!type) throw new Error("Cell Config cell type must not be empty");
    if (Object.hasOwn(cells, type)) throw new Error(`Duplicate canonical cell type at ${label}`);
    const definition = input.cells[rawType];
    assertPlainObject(definition, label);
    rejectUnknownKeys(definition, CELL_KEYS, label);
    const gateKind = String(definition.gateKind || "").toUpperCase();
    if (!GATE_KIND_SET.has(gateKind)) throw new Error(`Unsupported gate kind for ${label}`);
    assertPlainObject(definition.pins, `${label}.pins`);
    const pins = {};
    for (const [pinIndex, rawPin] of Object.keys(definition.pins).sort().entries()) {
      const pin = canonicalPinName(rawPin);
      const direction = definition.pins[rawPin];
      if (!DIRECTION_SET.has(direction)) throw new Error(`Unsupported pin direction for ${label}, pin #${pinIndex + 1}`);
      if (Object.hasOwn(pins, pin)) throw new Error(`Duplicate canonical pin for ${label}, pin #${pinIndex + 1}`);
      Object.defineProperty(pins, pin, { value: direction, enumerable: true, configurable: true, writable: true });
    }
    Object.defineProperty(cells, type, {
      value: { displayName: String(definition.displayName || rawType), gateKind, pins },
      enumerable: true, configurable: true, writable: true
    });
  }
  return { kind: CELL_CONFIG_KIND, version: CELL_CONFIG_VERSION, cells,
    ...(input.operatorProfiles !== undefined ? { operatorProfiles: normalizeOperatorProfileConfig(input.operatorProfiles) } : {}) };
}

export function serializeCellConfig(bundle, spacing = 2) {
  return JSON.stringify(parseCellConfig(bundle), null, spacing);
}

export function resolveCellConfigDefinition(bundle, cellType) {
  const cells = bundle?.cells, type = canonicalCellType(cellType);
  return cells && Object.hasOwn(cells, type) ? cells[type] : null;
}

export function setCellConfigDefinition(bundle, cellType, definition) {
  const type = canonicalCellType(cellType);
  return parseCellConfig({
    ...parseCellConfig(bundle),
    cells: { ...parseCellConfig(bundle).cells, [type]: definition }
  });
}

export function removeCellConfigDefinition(bundle, cellType) {
  const normalized = parseCellConfig(bundle);
  const cells = { ...normalized.cells };
  delete cells[canonicalCellType(cellType)];
  return { ...normalized, cells };
}

export function mergeCellConfigs(current, incoming) {
  const left = parseCellConfig(current);
  const right = parseCellConfig(incoming);
  const conflicts = Object.keys(right.cells).filter((type) => Object.hasOwn(left.cells, type)).sort();
  const profiles = right.operatorProfiles && mergeProfiles(left.operatorProfiles, right.operatorProfiles, conflicts);
  return {
    bundle: parseCellConfig({ ...left, cells: { ...left.cells, ...right.cells },
      ...(profiles && { operatorProfiles: profiles }) }),
    conflicts
  };
}

const profileSettings = ["logicalConstants", "namespaces"];

function profileTypes(profiles) {
  return new Set([...Object.keys(profiles.definitions || {}), ...Object.keys(profiles.properties || {}),
    ...(profiles.aliases || []).map(alias => alias.type)]);
}

export function summarizeCellConfig({ cells, operatorProfiles = {} }) {
  const count = Object.keys(cells).length;
  const operators = profileTypes(operatorProfiles).size;
  const settings = profileSettings.filter(name => Object.hasOwn(operatorProfiles, name)).length;
  return { cells: count, operators, settings, hasData: count + operators + settings > 0 };
}

// Each exact operator type owns its interface, alias and property evidence.
// Replace them together after confirmation to avoid mixing different families.
// A namespace list (including []) sets scope, so it is replaced as a unit.
function mergeProfiles(left = {}, right, conflicts) {
  const incoming = profileTypes(right);
  for (const type of [...profileTypes(left)].sort()) {
    if (incoming.has(type)) conflicts.push("operator " + type);
  }
  const merged = { ...left, ...right };
  for (const field of ["definitions", "properties"]) {
    if (!merged[field]) continue;
    const retained = Object.entries(left[field] || {}).filter(([type]) => !incoming.has(type));
    merged[field] = { ...Object.fromEntries(retained), ...right[field] };
  }
  if (merged.aliases) {
    merged.aliases = [...(left.aliases || []).filter(alias => !incoming.has(alias.type)), ...(right.aliases || [])]
      .sort((a, b) => a.type < b.type ? -1 : a.type > b.type ? 1 : 0);
  }
  for (const name of profileSettings) {
    if (Object.hasOwn(left, name) && Object.hasOwn(right, name) &&
        JSON.stringify(left[name]) !== JSON.stringify(right[name])) conflicts.push("operatorProfiles." + name);
  }
  return merged;
}

export function toInternalGateKind(gateKind) {
  return gateKind === "REGISTER" ? "dff" : String(gateKind || "BLACKBOX").toLowerCase();
}

export function canonicalCellType(value) {
  return String(value || "").trim().replace(/^\\/, "");
}

export function canonicalPinName(value) {
  return String(value || "").trim().replace(/^\\/, "");
}

function assertPlainObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
}

function rejectUnknownKeys(value, allowed, label) {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length) throw new Error(`${label} contains unknown field`);
}
