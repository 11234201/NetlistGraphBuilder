import { inferCellKind, inferPinDirection, ensureFallbackCellPinDirections, isMuxSelectPinName } from "./defaultCellRules.js";
import { resolveCellConfigDefinition, toInternalGateKind } from "./cellConfig.js";
import { findLibertyCell } from "./liberty_model.js";
import { LIBERTY_LIMITS } from "../contracts/liberty.js";
import { matchBuiltinCell } from "./builtin_cells.js";
import { getExactOperatorPortDefinitions } from "./operator_profiles.js";

const own = (object, key) => Object.hasOwn(object || {}, key) ? object[key] : undefined;
const known = (direction) => ["input", "output", "inout"].includes(direction);
const libraryPinWidths = new WeakMap();

// Widths require interface evidence, never a type-name or actual-expression
// guess. Cell Config and pin overrides set kinds/directions, not widths;
// retain independent library width evidence just as for other interface fields.
export function resolveCellPinFormalWidth(semantics, pinName) {
  const library = semantics.libraryCell;
  if (!library || !own(library.pins, pinName)) return own(semantics.builtinCell?.pins, pinName) ? 1 : null;
  const buses = library.buses;
  let cached = libraryPinWidths.get(library);
  if (!cached || cached.buses !== buses || cached.length !== buses?.length) {
    cached = { buses, length: buses?.length,
      widths: new Map((buses || []).map(bus => [bus.name, Math.abs(bus.from - bus.to) + 1])) };
    libraryPinWidths.set(library, cached);
  }
  return cached.widths.get(pinName) ?? 1;
}

export function resolveCellSemantics(cell, { moduleDefinition = null, cellConfig = null, cellLibrary = null, overrides = {},
  builtinCellRecognition = true, netRanges = null, getPinWidth = null, operatorProfiles = cellConfig?.operatorProfiles } = {}) {
  const configured = moduleDefinition ? null : resolveCellConfigDefinition(cellConfig, cell.type);
  const configuredKind = configured && configured.gateKind !== "AUTO";
  const libraryCell = moduleDefinition ? null : findLibertyCell(cellLibrary, cell.type);
  const match = builtinCellRecognition && !moduleDefinition && !cellLibrary
    ? matchBuiltinCell(cell, getPinWidth) : { definition: null, reason: null };
  const builtinCell = match.definition;
  const builtinRejection = configuredKind ? null : match.reason;
  const namingOptions = { preserveLegacyKinds: !builtinCellRecognition };
  const namingCandidate = inferCellKind(cell.type, null, namingOptions);
  const libraryKind = !builtinCellRecognition && libraryCell?.logic.legacyKind || libraryCell?.logic.kind;
  let kind = moduleDefinition ? { kind: "module", source: "module-definition" }
    : configuredKind ? { kind: toInternalGateKind(configured.gateKind), source: "user-config" }
      : libraryCell ? { kind: libraryKind, source: "library" }
        : builtinCell ? { kind: builtinCell.kind, source: "builtin" }
          : builtinRejection ? { kind: "blackbox", source: "unknown" } : namingCandidate;
  const operatorPortDefinitions = !moduleDefinition && !configuredKind && !libraryCell && !builtinCell && !builtinRejection
    ? getExactOperatorPortDefinitions(cell.type, operatorProfiles) : null;
  const operatorPins = operatorPortDefinitions?.length ? new Map(operatorPortDefinitions.map(port => [port.name, port.direction])) : null;
  const modulePorts = new Map((moduleDefinition?.ports || []).map((port) => [port.name, port]));
  const diagnostics = [];
  const warn = (code, message, pin = null) => {
    if (diagnostics.length < LIBERTY_LIMITS.maxDiagnostics) diagnostics.push({ code, severity: "warning", message,
      instance: cell.instance, cellType: cell.type, pin, sourceName: cellLibrary?.sourceName,
      ...((code.startsWith("builtin-") || code.startsWith("naming-")) && cell.span ? { span: cell.span } : {}) });
  };
  if (builtinRejection) warn(builtinRejection, builtinRejection === "builtin-definition-conflict"
    ? `${cell.type}: available libraries disagree on this cell; attach an explicit library to select its definition`
    : `${cell.type}: connected pins do not match the built-in interface; automatic logic recognition is unavailable`);
  if (cellLibrary && !moduleDefinition && !libraryCell) {
    warn("library-missing-cell", `${cell.type} is absent from ${cellLibrary.sourceName}; configured or naming rules apply`);
  }
  if (moduleDefinition && findLibertyCell(cellLibrary, cell.type)) {
    warn("library-module-conflict", `${cell.type} has a real Verilog module definition; module identity and declared ports take precedence`);
  }
  if (configuredKind && libraryCell && kind.kind !== libraryKind) {
    warn("library-kind-conflict", `${cell.type}: user-config ${kind.kind} takes precedence over library ${libraryKind}`);
  }
  let pinDirections = {};
  for (const pin of cell.pins || []) {
    const displayName = pin.pinDisplayName || pin.pin;
    const modulePort = modulePorts.get(pin.pin);
    const override = own(overrides, pin.pin) ?? own(overrides, displayName);
    const configuredDirection = own(configured?.pins, pin.pin) ?? own(configured?.pins, displayName);
    const libraryPin = own(libraryCell?.pins, pin.pin);
    const builtinPin = own(builtinCell?.pins, pin.pin);
    if (libraryCell && !libraryPin && !own(libraryCell.powerPins, pin.pin)) {
      warn("library-missing-pin", `${cell.instance}.${displayName} is absent from library cell ${cell.type}`, pin.pin);
    }
    let direction;
    if (known(modulePort?.direction)) direction = { direction: modulePort.direction, source: "module-definition", moduleName: moduleDefinition.name };
    else if (known(override) || override === "unknown") direction = { direction: override, source: "override" };
    else if (configuredDirection) direction = { direction: configuredDirection, source: "user-config" };
    else if (libraryPin && known(libraryPin.direction)) {
      direction = { direction: libraryPin.direction, source: "library", libraryName: libraryCell.libraryName,
        sourceName: libraryCell.sourceName, span: libraryPin.span };
      if (libraryCell.logic.selectPin === pin.pin) direction.role = "select";
      else if (libraryPin.clock) direction.role = "clock";
    } else if (libraryPin?.direction === "internal") {
      direction = { direction: "unknown", source: "library", role: "internal", libraryName: libraryCell.libraryName };
      warn("library-internal-pin", `${cell.instance}.${displayName} is an internal library pin; excluded from data connectivity`, pin.pin);
    } else if (own(libraryCell?.powerPins, pin.pin)) {
      direction = { direction: "unknown", source: "library", role: "power", libraryName: libraryCell.libraryName };
    } else if (builtinPin) direction = { ...builtinPin, source: "builtin" };
    else if (operatorPins?.has(pin.pin)) direction = { direction: operatorPins.get(pin.pin), source: "operator-profile" };
    else direction = inferPinDirection(pin.pin, cell.type, namingCandidate);
    if (kind.kind === "mux" && !direction.role && (libraryCell?.logic?.selectPin === pin.pin || builtinPin?.role === "select" ||
        (configuredKind && isMuxSelectPinName(pin.pin)))) direction = { ...direction, role: "select" };
    if (libraryPin && known(libraryPin.direction) && ["override", "user-config"].includes(direction.source) && direction.direction !== libraryPin.direction) {
      warn("library-direction-conflict", `${cell.instance}.${displayName}: ${direction.source} ${direction.direction} takes precedence over library ${libraryPin.direction}`, pin.pin);
    }
    Object.defineProperty(pinDirections, displayName, { value: direction, enumerable: true, configurable: true, writable: true });
  }
  if (kind.naming) {
    kind = inferCellKind(cell.type, { pins: cell.pins, pinDirections, netRanges, getPinWidth }, namingOptions);
    if (["ambiguous", "interface-mismatch", "budget-exceeded"].includes(kind.naming.status)) {
      warn(`naming-${kind.naming.status}`, `${cell.type}: naming fallback is ${kind.naming.status}; retained as an unverified blackbox`);
    }
  }
  if (kind.source === "unknown") {
    const inferred = ensureFallbackCellPinDirections(pinDirections);
    for (const [pin, direction] of Object.entries(pinDirections)) {
      if (["override", "user-config"].includes(direction.source)) inferred[pin] = direction;
    }
    pinDirections = inferred;
  }
  return { kind, pinDirections, libraryCell, builtinCell, builtinRejection, diagnostics };
}
