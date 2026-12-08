import { getConnectionSourceReferences, getPinConnectionStructure, getStructuralReference,
  MAX_CONNECTION_VECTOR_WIDTH } from "./connection_resolver.js";

export function createDesign() {
  return {
    modules: [],
    diagnostics: []
  };
}

export const MAX_VECTOR_WIDTH = MAX_CONNECTION_VECTOR_WIDTH;

export function isExpandableRange(msb, lsb) {
  return Number.isSafeInteger(msb) && Number.isSafeInteger(lsb) && Math.abs(msb - lsb) < MAX_VECTOR_WIDTH;
}

const moduleIndexes = new WeakMap();

export function createModule(name, displayName = name, span = null) {
  return {
    name,
    displayName,
    span,
    portOrder: [],
    ports: [],
    nets: [],
    cells: [],
    assigns: [],
    alwaysBlocks: [],
    diagnostics: []
  };
}

export function ensurePort(module, name, displayName = name, direction = "unknown", range = null) {
  const indexes = getModuleIndexes(module);
  let port = indexes.portByName.get(name);
  if (!port) {
    port = { name, displayName, direction, ...(range ? { range: { ...range } } : {}) };
    module.ports.push(port);
    indexes.portByName.set(name, port);
    indexes.portCount = module.ports.length;
  } else {
    port.displayName = port.displayName || displayName;
    if (direction !== "unknown") {
      port.direction = direction;
    }
    if (range) {
      port.range = { ...range };
    }
  }

  if (!indexes.portOrderNames.has(name)) {
    module.portOrder.push(name);
    indexes.portOrderNames.add(name);
    indexes.portOrderCount = module.portOrder.length;
  }

  ensureNet(module, name, displayName, "port", range);
  return port;
}

export function ensureNet(module, name, displayName = name, declaredKind = "implicit", range = null) {
  const indexes = getModuleIndexes(module);
  let net = indexes.netByName.get(name);
  if (!net) {
    net = { name, displayName, declaredKind, ...(range ? { range: { ...range } } : {}) };
    module.nets.push(net);
    indexes.netByName.set(name, net);
    indexes.netCount = module.nets.length;
    return net;
  }

  net.displayName = net.displayName || displayName;
  if (net.declaredKind === "implicit" || declaredKind === "port") {
    net.declaredKind = declaredKind;
  }
  if (range) {
    net.range = { ...range };
  }
  return net;
}

export function addCell(module, cell) {
  module.cells.push(cell);
  for (const pin of cell.pins) {
    const references = getConnectionSourceReferences(getPinConnectionStructure(pin));
    for (const reference of references) {
      const selector = reference.selector;
      if (selector?.kind === "range" && !isExpandableRange(selector.left, selector.right)) {
        module.diagnostics.push(vectorRangeDiagnostic(module.name, reference.name, selector.left, selector.right, cell.span));
      }
      const name = reference.literal ? reference.name : reference.rootName;
      const displayName = reference.literal ? reference.displayName : reference.rootDisplayName || reference.rootName;
      const net = ensureNet(module, name, displayName, reference.literal ? "literal" : "implicit");
      if (reference.escapedRoot || reference.escaped) net.escaped = true;
    }
  }
}

export function vectorRangeDiagnostic(moduleName, name, msb, lsb, span) {
  return { code: "vector-width-limit", severity: "warning", moduleName, net: name,
    msb, lsb, span, ...span, message: `Unexpanded vector '${name}' exceeds the supported width or integer range` };
}

export function getPinNetReferences(pin, onInvalidRange) {
  if (!pin.connection && !pin.reference) {
    const escaped = pin.escaped ?? pin.netDisplayName?.startsWith("\\");
    return pin.net ? expandReference({
      name: pin.net,
      displayName: pin.netDisplayName || pin.net,
      ...(escaped ? { escaped: true } : {}),
      ...(pin.netKind === "literal" ? { literal: true } : {})
    }, onInvalidRange) : [];
  }
  const references = [];
  const visit = (connection) => {
    if (connection.kind === "reference") {
      for (const ref of expandReference(connection, onInvalidRange)) references.push(ref);
    } else if (connection.kind === "concat") connection.items.forEach(visit);
  };
  visit(pin.connection || pin.reference);
  return references;
}

function expandReference(reference, onInvalidRange) {
  if (reference.escaped) return [reference];
  const match = String(reference.name).match(/^(.*)\[(-?\d+):(-?\d+)\]$/);
  if (!match) return [reference];
  const [, base, msbText, lsbText] = match;
  const displayBase = String(reference.displayName || reference.name).replace(/\[(-?\d+):(-?\d+)\]$/, "");
  const msb = Number(msbText);
  const lsb = Number(lsbText);
  const step = msb <= lsb ? 1 : -1;
  if (!isExpandableRange(msb, lsb)) {
    onInvalidRange?.(reference, msb, lsb);
    return [reference];
  }
  const result = [];
  for (let bit = msb; ; bit += step) {
    result.push({ ...reference, name: `${base}[${bit}]`, displayName: `${displayBase}[${bit}]` });
    if (bit === lsb) break;
  }
  return result;
}

export function addAssign(module, assign) {
  module.assigns.push(assign);
  for (const [connection, name, displayName, literal] of [
    [assign.lhsConnection, assign.lhs, assign.lhsDisplayName, false],
    [assign.rhsConnection, assign.rhs, assign.rhsDisplayName, assign.rhsKind === "literal"]
  ]) {
    const references = getConnectionSourceReferences(connection ||
      getStructuralReference({ name, displayName, ...(literal ? { literal: true } : {}) }));
    for (const reference of references) {
      const net = ensureNet(module, reference.literal ? reference.name : reference.rootName,
        reference.literal ? reference.displayName : reference.rootDisplayName || reference.rootName,
        reference.literal ? "literal" : "implicit");
      if (reference.escapedRoot || reference.escaped) net.escaped = true;
    }
  }
}

export function addEntityAttributes(entity, entries = []) {
  if (!entity || !Array.isArray(entries) || entries.length === 0) return entity;
  if (!Array.isArray(entity.attributes)) {
    entity.attributes = [];
  }
  for (const entry of entries) {
    entity.attributes.push({ ...entry });
  }
  return entity;
}

export function getNetDisplayName(module, name) {
  const net = getModuleIndexes(module).netByName.get(name);
  return net?.displayName || name;
}

export function getPortDisplayName(module, name) {
  const port = getModuleIndexes(module).portByName.get(name);
  return port?.displayName || getNetDisplayName(module, name);
}

function getModuleIndexes(module) {
  let indexes = moduleIndexes.get(module);
  if (
    !indexes ||
    indexes.ports !== module.ports ||
    indexes.nets !== module.nets ||
    indexes.portOrder !== module.portOrder ||
    indexes.portCount !== module.ports.length ||
    indexes.netCount !== module.nets.length ||
    indexes.portOrderCount !== module.portOrder.length
  ) {
    indexes = {
      ports: module.ports,
      nets: module.nets,
      portOrder: module.portOrder,
      portCount: module.ports.length,
      netCount: module.nets.length,
      portOrderCount: module.portOrder.length,
      portByName: indexFirstByName(module.ports),
      netByName: indexFirstByName(module.nets),
      portOrderNames: new Set(module.portOrder)
    };
    moduleIndexes.set(module, indexes);
  }
  return indexes;
}

function indexFirstByName(items) {
  const index = new Map();
  for (const item of items) {
    if (!index.has(item.name)) index.set(item.name, item);
  }
  return index;
}
