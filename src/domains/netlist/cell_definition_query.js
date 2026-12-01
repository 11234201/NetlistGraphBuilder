import { CELL_CONFIG_GATE_KINDS } from "../../infer/cellConfig.js";
import { inferCellKind, inferPinDirection } from "../../infer/defaultCellRules.js";
import { matchBuiltinCell } from "../../infer/builtin_cells.js";

export function collectCellTypeSummary(design, cellType) {
  const type = String(cellType || "");
  const pins = new Map();
  let instanceCount = 0;
  for (const module of design?.modules || []) {
    for (const cell of module.cells || []) {
      if (cell.type !== type) continue;
      instanceCount += 1;
      for (const pin of cell.pins || []) {
        const name = pin.pinDisplayName || pin.pin;
        const current = pins.get(pin.pin) || { name, canonicalName: pin.pin, count: 0 };
        if (name === pin.pin || (current.name !== pin.pin && name < current.name)) current.name = name;
        current.count += 1;
        pins.set(pin.pin, current);
      }
    }
  }
  return {
    cellType: type,
    displayName: cellType,
    instanceCount,
    pins: [...pins.values()].sort((left, right) => left.name.localeCompare(right.name))
  };
}

export function createInferredCellDefinition(summary, { builtinCellRecognition = true, preferAutomatic = false } = {}) {
  const match = builtinCellRecognition ? matchBuiltinCell({ type: summary.cellType,
    pins: [...new Set(summary.pins.map((pin) => pin.canonicalName))].map((pin) => ({ pin })) }) : { definition: null, reason: null };
  const builtin = match.definition;
  const candidate = inferCellKind(summary.cellType);
  const pinDirections = Object.fromEntries(summary.pins.map((pin) => [pin.canonicalName,
    inferPinDirection(pin.canonicalName, summary.cellType, candidate)]));
  // The editor only has interface names, not an instance's connections. This
  // screens suggestions; it does not persist or assert dependency evidence.
  const inferredKind = builtin?.kind || (match.reason ? "blackbox" : inferCellKind(summary.cellType, {
    pins: summary.pins.map((pin) => ({ pin: pin.canonicalName, net: "interface" })), pinDirections
  }).kind);
  const gateKind = inferredKind === "dff" ? "REGISTER" : inferredKind.toUpperCase();
  return {
    displayName: summary.displayName,
    gateKind: builtin && preferAutomatic ? "AUTO" : CELL_CONFIG_GATE_KINDS.includes(gateKind) ? gateKind : "BLACKBOX",
    pins: Object.fromEntries(summary.pins.map((pin) => [
      pin.canonicalName,
      builtin?.pins[pin.canonicalName]?.direction || pinDirections[pin.canonicalName].direction
    ]))
  };
}

export function createCellDefinitionDraft(summary, saved, options = {}) {
  const inferred = createInferredCellDefinition(summary, { ...options, preferAutomatic: true });
  return {
    inferredPins: inferred.pins,
    savedPins: saved?.pins || {},
    allowAutomatic: inferred.gateKind === "AUTO" || saved?.gateKind === "AUTO",
    definition: saved?.gateKind === "AUTO" ? { ...saved, pins: { ...inferred.pins, ...saved.pins } } : saved || inferred
  };
}

export function prepareCellDefinitionSave(definition, draft) {
  if (definition.gateKind !== "AUTO") return definition;
  // Displayed defaults remain automatic; existing user overrides remain explicit.
  const pins = Object.fromEntries(Object.entries(definition.pins).filter(([pin, direction]) =>
    Object.hasOwn(draft.savedPins, pin) || direction !== draft.inferredPins[pin]));
  return { ...definition, pins };
}
