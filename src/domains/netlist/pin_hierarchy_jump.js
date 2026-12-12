import { getOccurrenceConnectivityTemplate } from "./hierarchy_connectivity.js";
import { findModuleOccurrences } from "./module_hierarchy.js";

export function resolveStepIntoPinTarget(templates, context, instance, pinName, terminalId = pinName) {
  const rootModuleName = context.rootModuleName || context.moduleName;
  const parentPath = context.occurrencePath || [];
  const parent = getOccurrenceConnectivityTemplate(templates, rootModuleName, parentPath);
  const cell = parent?.moduleName === context.moduleName && parent.cellByInstance.get(instance);
  if (!cell?.childModuleName || cell.blackbox === true) return { ok: false, reason: cell ? "blackbox" : "unresolved-pin" };
  const occurrencePath = [...parentPath, instance];
  const child = getOccurrenceConnectivityTemplate(templates, rootModuleName, occurrencePath);
  const pins = cell.pins.filter(pin => pin.childPortName === pinName &&
    (terminalId === pinName || terminalId === pin.slot));
  const port = child?.portByName.get(pinName);
  if (!port || !pins.length || pins.some(pin => !pin.net || !pin.childNet)) {
    return { ok: false, reason: "unresolved-pin" };
  }
  const bit = terminalId !== pinName && pins.length === 1 ? child.portByName.get(pins[0].childNet) : null;
  const range = Number.isSafeInteger(bit?.bitIndex)
    ? { msb: bit.bitIndex, lsb: bit.bitIndex } : port.range;
  return {
    ok: true, rootModuleName, occurrencePath, moduleName: child.moduleName,
    portName: pinName, portNet: bit?.name || pinName, direction: port.direction,
    signalSpan: range ? { signalId: pinName, left: range.msb, right: range.lsb } : null
  };
}

export function resolveStepOutPortTarget(templates, roots, context, portName, portNet = portName) {
  let { occurrencePath, rootModuleName } = context;
  if (!occurrencePath?.length) {
    const parents = findModuleOccurrences(roots, context.moduleName).filter(item => item.occurrencePath.length);
    if (parents.length > 1 || roots.truncated) {
      const occurrences = parents.toSorted((left, right) => compareNames(
        JSON.stringify([left.rootModuleName, ...left.occurrencePath]),
        JSON.stringify([right.rootModuleName, ...right.occurrencePath])));
      return { ok: false, reason: occurrences.length ? "ambiguous-parent" : "occurrence-limit", occurrences };
    }
    if (!parents.length) return { ok: false, reason: "already-at-top" };
    ({ occurrencePath, rootModuleName } = parents[0]);
  }
  const child = getOccurrenceConnectivityTemplate(templates, rootModuleName, occurrencePath);
  const parentPath = occurrencePath.slice(0, -1);
  const parent = getOccurrenceConnectivityTemplate(templates, rootModuleName, parentPath);
  const instance = occurrencePath.at(-1);
  const cell = parent?.cellByInstance.get(instance);
  if (child?.moduleName !== context.moduleName || !child.portByName.has(portName) ||
      cell?.childModuleName !== child.moduleName) return { ok: false, reason: "unresolved-pin" };
  const pins = cell.pins.filter(pin => pin.childPortName === portName &&
    (portNet === portName || pin.childNet === portNet));
  if (!pins.length || pins.some(pin => !pin.net || !pin.childNet)) return { ok: false, reason: "unresolved-pin" };
  return {
    ok: true, rootModuleName, occurrencePath: parentPath, moduleName: parent.moduleName, instance,
    pinName: portName, terminalId: pins.length === 1 ? pins[0].slot : portName,
    netNames: [...new Set(pins.map(pin => pin.net))].sort(compareNames)
  };
}

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}
