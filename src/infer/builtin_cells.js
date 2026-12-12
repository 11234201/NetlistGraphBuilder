import { builtinCellCatalog, builtinCellConflicts } from "./builtin_cell_catalog_data.js";
import { inferCellKind } from "./defaultCellRules.js";

// Exact one-bit interfaces from Yosys techlibs/common/simcells.v. An
// inverted B input cannot be represented by an ordinary AND/OR symbol.
const negativeInputGate = {
  kind: "complex", status: "combinational", category: "complex",
  pins: { A: { direction: "input" }, B: { direction: "input" }, Y: { direction: "output" } },
  outputs: { Y: ["A", "B"] }, sourceFamilies: ["Yosys simcells"]
};
const mappedGates = Object.freeze({
  "$_ANDNOT_": negativeInputGate,
  "$_ORNOT_": negativeInputGate,
  "$_MUX_": {
    kind: "mux", status: "combinational", category: "gate",
    pins: { ...negativeInputGate.pins, S: { direction: "input", role: "select" } },
    outputs: { Y: ["A", "B", "S"] }, sourceFamilies: ["Yosys simcells"]
  }
});

// These are interface and dependency facts, not a timing library. Freeze the
// shared records once; graph nodes may safely retain them without copying.
for (const entry of [...Object.values(builtinCellCatalog), ...Object.values(mappedGates)]) {
  for (const pin of Object.values(entry.pins)) Object.freeze(pin);
  for (const pins of Object.values(entry.outputs)) Object.freeze(pins);
  Object.freeze(entry.pins); Object.freeze(entry.outputs);
  Object.freeze(entry.sourceFamilies); Object.freeze(entry);
}
Object.freeze(builtinCellCatalog);
const conflicts = new Set(builtinCellConflicts);
const classifiedCells = new Map();
const descriptiveKinds = new Set(["complex", "multi-output", "constant", "latch", "clock-gate", "tri-state", "physical", "macro"]);
const compoundKinds = new Set(["aoi", "oai", "ao", "oa"]);
const adderKinds = new Set(["fa", "ha"]);

export function findBuiltinCell(cellType) {
  // The parser already removed the lexical escape. A remaining backslash is
  // part of the canonical identifier and must not alias a different cell.
  if (Object.hasOwn(mappedGates, cellType)) return mappedGates[cellType];
  if (!Object.hasOwn(builtinCellCatalog, cellType)) return null;
  const definition = builtinCellCatalog[cellType];
  if (definition.kind !== "blackbox" || !descriptiveKinds.has(definition.category)) return definition;
  if (classifiedCells.has(cellType)) return classifiedCells.get(cellType);
  // Keep the audited catalog facts intact. Known categories and the shared
  // naming classifier describe this cell; dependencies still come exclusively
  // from its verified per-output facts, never from the chosen display kind.
  let kind = definition.category;
  if (definition.category === "complex" || definition.category === "multi-output") {
    const naming = inferCellKind(cellType);
    const candidates = definition.category === "complex" ? compoundKinds : adderKinds;
    if (naming.source === "rule" && candidates.has(naming.kind)) kind = naming.kind;
  }
  const classified = Object.freeze({ ...definition, kind, legacyKind: definition.kind });
  classifiedCells.set(cellType, classified);
  return classified;
}

export function matchBuiltinCell(cell, getPinWidth = null) {
  if (conflicts.has(cell.type)) return { definition: null, reason: "builtin-definition-conflict" };
  const definition = findBuiltinCell(cell.type);
  if (!definition) return { definition: null, reason: null };
  const seen = new Set();
  for (const pin of cell.pins || []) {
    const name = pin.pin;
    if (!Object.hasOwn(definition.pins, name) || seen.has(name) || !hasScalarConnection(pin) ||
        (Object.hasOwn(mappedGates, cell.type) && getPinWidth && getPinWidth(pin) !== 1)) {
      return { definition: null, reason: "builtin-interface-mismatch" };
    }
    seen.add(name);
  }
  if (Object.hasOwn(mappedGates, cell.type) && seen.size !== Object.keys(definition.pins).length)
    return { definition: null, reason: "builtin-interface-mismatch" };
  // Unconnected outputs and power pins are legal. Missing dependency inputs
  // are checked per output against the effective ports by cell_connectivity.
  return { definition, reason: null };
}

function hasScalarConnection(pin) {
  if (pin.connection?.kind === "concat") return false;
  const reference = pin.connection?.kind === "reference" ? pin.connection : {
    name: pin.net, escaped: pin.escaped ?? pin.netDisplayName?.startsWith("\\")
  };
  if (reference.escaped) return true;
  // Check the IR reference's cardinality without expanding a potentially huge
  // range. An escaped name containing brackets is a literal scalar identifier.
  const range = String(reference.name || "").match(/\[(-?\d+):(-?\d+)\]$/);
  if (!range) return true;
  const msb = Number(range[1]), lsb = Number(range[2]);
  return Number.isSafeInteger(msb) && Number.isSafeInteger(lsb) && msb === lsb;
}

export function builtinCellTitle(definition) {
  if (compoundKinds.has(definition.kind) || adderKinds.has(definition.kind)) return definition.kind.toUpperCase();
  const titles = { complex: "COMBINATIONAL", "multi-output": "MULTI-OUTPUT", constant: "CONSTANT",
    latch: "LATCH", "clock-gate": "CLOCK GATE", "tri-state": "TRI-STATE", physical: "PHYSICAL", macro: "MACRO" };
  return titles[definition.category] || null;
}
