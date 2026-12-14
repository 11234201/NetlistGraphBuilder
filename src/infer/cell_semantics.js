import { inferCellKind, validateCellCandidate, inferPinDirection, ensureFallbackCellPinDirections, isMuxSelectPinName } from "./defaultCellRules.js";
import { resolveCellConfigDefinition, toInternalGateKind } from "./cellConfig.js";
import { findLibertyCell } from "./liberty_model.js";
import { LIBERTY_LIMITS } from "../contracts/liberty.js";
import { matchBuiltinCell } from "./builtin_cells.js";
import { selectCellCandidate, resolveOperatorProfile, OPERATOR_PROFILE_LIMITS } from "./operator_profiles.js";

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
  builtinCellRecognition = true, netRanges = null, getPinWidth = null, operatorProfiles = cellConfig?.operatorProfiles,
  operatorInputs = null, directionsOnly = false } = {}) {
  const configured = moduleDefinition ? null : resolveCellConfigDefinition(cellConfig, cell.type);
  const configuredKind = configured && configured.gateKind !== "AUTO";
  const libraryCell = moduleDefinition ? null : findLibertyCell(cellLibrary, cell.type);
  const match = builtinCellRecognition && !moduleDefinition && !cellLibrary
    ? matchBuiltinCell(cell, getPinWidth) : { definition: null, reason: null };
  const builtinCell = match.definition;
  const builtinRejection = configuredKind ? null : match.reason;
  const selection = moduleDefinition || configuredKind || libraryCell || builtinCell || builtinRejection
    ? null : selectCellCandidate(cell.type, operatorProfiles, !builtinCellRecognition);
  const libraryKind = !builtinCellRecognition && libraryCell?.logic.legacyKind || libraryCell?.logic.kind;
  let kind = moduleDefinition ? { kind: "module", source: "module-definition" }
    : configuredKind ? { kind: toInternalGateKind(configured.gateKind), source: "user-config" }
      : libraryCell ? { kind: libraryKind, source: "library" }
        : builtinCell ? { kind: builtinCell.kind, source: "builtin" }
          : builtinRejection ? { kind: "blackbox", source: "unknown" } : selection.candidate;
  // A drawing override may force BLACKBOX while leaving pin directions
  // automatic (e.g. the sum output of an FA). Never reopen type inference.
  const pinHint = configuredKind && kind.kind === "blackbox"
    ? inferCellKind(cell.type, null, { preserveLegacyKinds: !builtinCellRecognition }) : kind;
  const operatorPins = selection?.ports.length ? new Map(selection.ports.map(port => [port.name, port])) : null;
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
    else if (operatorPins?.has(pin.pin)) direction = { direction: operatorPins.get(pin.pin).direction, source: "operator-profile" };
    else direction = inferPinDirection(pin.pin, cell.type, pinHint);
    if (["mux", "pmux"].includes(kind.kind) && !direction.role && (libraryCell?.logic?.selectPin === pin.pin || builtinPin?.role === "select" ||
        ((configuredKind || selection) && !operatorPins && isMuxSelectPinName(pin.pin)))) direction = { ...direction, role: "select" };
    if (libraryPin && known(libraryPin.direction) && ["override", "user-config"].includes(direction.source) && direction.direction !== libraryPin.direction) {
      warn("library-direction-conflict", `${cell.instance}.${displayName}: ${direction.source} ${direction.direction} takes precedence over library ${libraryPin.direction}`, pin.pin);
    }
    Object.defineProperty(pinDirections, displayName, { value: direction, enumerable: true, configurable: true, writable: true });
  }
  if (directionsOnly) {
    // A name alone cannot establish that an unsupported scalar connection
    // is an input. An exact interface or an evidenced word operand can.
    if (kind.naming && !selection?.exact && (!kind.naming.operatorFamily ||
        (scalarGateKinds.has(kind.kind) && !cell.pins.some(pin => getPinWidth?.(pin) > 1)))) {
      kind = validateCellCandidate(kind, { pins: cell.pins, pinDirections, netRanges });
    }
    return { kind, pinDirections, libraryCell, builtinCell };
  }
  const operatorInfo = classifyOperator(cell, kind, pinDirections, selection, operatorProfiles, operatorInputs);
  if (operatorInfo?.ports) {
    for (const port of operatorInfo.ports) {
      const rule = pinDirections[port.displayName];
      if (rule && !rule.role && port.role && port.direction === port.expectedDirection) {
        rule.role = port.role;
        rule.roleSource = port.roleSource;
      }
    }
  }
  if (kind.naming) {
    kind = validateCellCandidate(kind, { pins: cell.pins, pinDirections, netRanges }, operatorInfo);
    if (["ambiguous", "interface-mismatch", "budget-exceeded"].includes(kind.naming.status)) {
      warn(`naming-${kind.naming.status}`, `${cell.type}: naming fallback is ${kind.naming.status}; retained as an unverified blackbox`);
    }
  }
  if (operatorInfo) {
    const available = Math.max(0, LIBERTY_LIMITS.maxDiagnostics - diagnostics.length);
    diagnostics.push(...operatorInfo.diagnostics.slice(0, available));
  }
  if (kind.source === "unknown") {
    const inferred = ensureFallbackCellPinDirections(pinDirections);
    for (const [pin, direction] of Object.entries(pinDirections)) {
      if (["override", "user-config"].includes(direction.source)) inferred[pin] = direction;
    }
    pinDirections = inferred;
  }
  return { kind, pinDirections, libraryCell, builtinCell, builtinRejection, diagnostics, operatorInfo };
}

function gateMuxProfile(cell, kind, pins) {
  if (pins.length > OPERATOR_PROFILE_LIMITS.pins) return { aliases: [{ type: cell.type, family: "MUX" }] };
  const ports = pins.map(({ name, direction, role }) => role === "select"
    ? { name, direction: "input", role }
    : { name, direction, role: direction === "output" ? "result" : "data" });
  return { definitions: { [cell.type]: { id: "gate.mux.v1", family: "MUX", source: kind.source, ports } } };
}

const scalarGateKinds = new Set(["and", "or", "xor", "xnor", "buf", "inv", "dff", "fa", "ha"]);

function classifyOperator(cell, kind, directions, selection, profiles, operatorInputs) {
  if (!operatorInputs) return null;
  const { exact, namespace } = selection || {};
  const declaredMux = !selection && kind.kind === "mux";
  const family = kind.naming?.operatorFamily;
  if (!declaredMux && !exact && !namespace && !family) return null;
  if (kind.naming?.status === "ambiguous" || kind.naming?.status === "budget-exceeded") return null;
  const { pins, parameters } = operatorInputs(kind, directions, exact);
  // Scalar conventions support extra pins, optional outputs and alternative
  // spellings which are outside the vector operator templates.
  const properties = own(profiles?.properties, cell.type);
  const sequentialPorts = family === "DFF" && pins.some(pin => pin.name === "clocked_on") &&
    pins.some(pin => pin.name === "next_state");
  if (!exact && !properties && !sequentialPorts && scalarGateKinds.has(kind.kind) &&
      pins.length <= OPERATOR_PROFILE_LIMITS.pins && !pins.some(pin => pin.actualWidth > 1)) return null;
  const input = { cellType: cell.type, instance: cell.instance, span: cell.span, pins, parameters, properties };
  const result = declaredMux ? resolveOperatorProfile(input, gateMuxProfile(cell, kind, pins))
    : resolveOperatorProfile(input, profiles, selection);
  if (!result.applicable && !result.diagnostics?.length) return null;
  return { ...result, origin: "instance", semanticSource: kind.source };
}
