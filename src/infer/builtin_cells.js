import { builtinCellCatalog, builtinCellConflicts } from "./builtin_cell_catalog_data.js";

// These are interface and dependency facts, not a timing library. Freeze the
// shared records once; graph nodes may safely retain them without copying.
for (const entry of Object.values(builtinCellCatalog)) {
  for (const pin of Object.values(entry.pins)) Object.freeze(pin);
  for (const pins of Object.values(entry.outputs)) Object.freeze(pins);
  Object.freeze(entry.pins); Object.freeze(entry.outputs);
  Object.freeze(entry.sourceFamilies); Object.freeze(entry);
}
Object.freeze(builtinCellCatalog);
const conflicts = new Set(builtinCellConflicts);

export function findBuiltinCell(cellType) {
  // The parser already removed the lexical escape. A remaining backslash is
  // part of the canonical identifier and must not alias a different cell.
  return Object.hasOwn(builtinCellCatalog, cellType) ? builtinCellCatalog[cellType] : null;
}

export function matchBuiltinCell(cell) {
  if (conflicts.has(cell.type)) return { definition: null, reason: "builtin-definition-conflict" };
  const definition = findBuiltinCell(cell.type);
  if (!definition) return { definition: null, reason: null };
  const seen = new Set();
  for (const pin of cell.pins || []) {
    const name = pin.pin;
    if (!Object.hasOwn(definition.pins, name) || seen.has(name) || !hasScalarConnection(pin)) {
      return { definition: null, reason: "builtin-interface-mismatch" };
    }
    seen.add(name);
  }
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
  const titles = { complex: "COMBINATIONAL", "multi-output": "MULTI-OUTPUT", constant: "CONSTANT",
    latch: "LATCH", "clock-gate": "CLOCK GATE", "tri-state": "TRI-STATE", physical: "PHYSICAL", macro: "MACRO" };
  return titles[definition.category] || null;
}
