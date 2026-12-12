import { normalizeProviderResult, ProviderDtoError, PROVIDER_LIMITS } from "../../contracts/data_provider.js";
import { createDocumentEnvelope } from "../../contracts/document.js";
import { immutableSnapshot } from "../../foundation/immutable_snapshot.js";
import { createModule } from "../../netlist/model.js";

// Source facts only: no parsing, inference, graph transforms or UI state.
export function providerModuleToIr(value, { hydrated, childCount } = {}) {
  const module = moduleFromDto(normalizeProviderResult("design.getModuleGraph", value));
  if (hydrated !== undefined) module.hydrated = hydrated;
  if (childCount !== undefined) module.providerChildCount = childCount;
  return immutableSnapshot(module);
}

export function providerModuleStub(info, name, childCount) {
  if (typeof name !== "string" || !name || name.length > PROVIDER_LIMITS.maxStringLength)
    throw new ProviderDtoError("$.moduleName", "expected a bounded canonical module identity");
  return immutableSnapshot({ ...createModule(name, name), hydrated: false,
    ...(childCount !== undefined && { providerChildCount: childCount }),
    providerBinding: { designId: info.designId, sourceRevision: info.sourceRevision } });
}

export function providerDesignToDocument(infoValue, moduleValues, options = {}) {
  const info = normalizeProviderResult("design.getInfo", infoValue);
  if (options.skeleton) {
    const page = options.skeleton;
    const names = new Set([...info.topModules, ...page.nodes.map(node => node.moduleName)]);
    const children = new Map(page.nodes.map(node => [node.moduleName, node.childCount]));
    children.set(page.rootModuleName, page.nodes.length);
    if (options.refreshModule) names.add(options.refreshModule);
    return createDocumentEnvelope({ documentId: options.documentId ?? `provider:${info.designId}`, domainId: "netlist",
      sourceRevision: info.sourceRevision,
      source: { name: options.name ?? "Live EDA", kind: "text", mediaType: "application/vnd.ngb.provider+json", size: 0 },
      model: { modules: [...names].map(name => providerModuleStub(info, name, children.get(name))),
        provider: info, diagnostics: [], lazy: true } });
  }
  if (!Array.isArray(moduleValues) || !moduleValues.length || moduleValues.length > PROVIDER_LIMITS.maxObjects)
    throw new ProviderDtoError("$.modules", "expected a bounded, nonempty list of loaded module DTOs");
  const seen = new Set(), modules = [];
  for (let index = 0; index < moduleValues.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(moduleValues, index);
    if (!descriptor || !Object.hasOwn(descriptor, "value")) throw new ProviderDtoError(`$.modules[${index}]`, "expected a loaded module data record");
    const dto = normalizeProviderResult("design.getModuleGraph", descriptor.value);
    if (dto.designId !== info.designId) throw new ProviderDtoError(`$.modules[${index}].designId`, "must match the design identity");
    if (dto.sourceRevision !== info.sourceRevision) throw new ProviderDtoError(`$.modules[${index}].sourceRevision`, "must match the design revision");
    if (seen.has(dto.canonicalId)) throw new ProviderDtoError(`$.modules[${index}].canonicalId`, "duplicate module identity; parameter variants require distinct canonical module identities");
    seen.add(dto.canonicalId);
    modules.push(moduleFromDto(dto));
  }
  return createDocumentEnvelope({ documentId: options.documentId ?? `provider:${info.designId}`, domainId: "netlist",
    sourceRevision: info.sourceRevision,
    source: { name: options.name ?? "Live EDA", kind: "text", mediaType: "application/vnd.ngb.provider+json", size: 0 },
    model: { modules, diagnostics: modules.flatMap(module => module.diagnostics), provider: info },
    diagnostics: modules.flatMap(module => module.diagnostics) });
}

// The existing inference boundary consumes authoritative per-instance pin facts
// through this explicit input. Never persist these as user edits or enable Debug.
// Explicit user pin overrides win; no caller-owned record is modified.
export function providerModuleGraphOverrides(value, userOverrides = {}) {
  const dto = normalizeProviderResult("design.getModuleGraph", value);
  return mergeProviderGraphOverrides({ providerGraphOverrides: graphFacts(dto) }, userOverrides);
}

export function mergeProviderGraphOverrides(module, overrides) {
  if (!module?.providerGraphOverrides) return overrides;
  const userOverrides = overrides || {};
  const directions = new Map(Object.entries(module.providerGraphOverrides.cellPinDirections).map(([instance, pins]) => [instance, new Map(Object.entries(pins))]));
  for (const [instance, pins] of Object.entries(userOverrides.cellPinDirections || {})) {
    const merged = directions.get(instance) || new Map();
    for (const [pin, direction] of Object.entries(pins)) {
      if (!["input", "output", "inout", "unknown"].includes(direction))
        throw new ProviderDtoError("$.overrides.cellPinDirections", "invalid explicit pin direction");
      merged.set(pin, direction);
    }
    directions.set(instance, merged);
  }
  return immutableSnapshot({ ...userOverrides,
    cellPinDirections: Object.fromEntries([...directions].map(([instance, pins]) => [instance, Object.fromEntries(pins)])) });
}

function moduleFromDto(dto) {
  const module = createModule(dto.canonicalId, dto.displayName);
  module.providerGraphOverrides = graphFacts(dto);
  module.providerBinding = { designId: dto.designId, sourceRevision: dto.sourceRevision };
  module.escaped = dto.escaped;
  module.parameterBinding = dto.parameterBinding;
  module.occurrencePath = dto.occurrencePath;
  if (dto.rootModuleName !== undefined) module.providerRootModuleName = dto.rootModuleName;
  module.parameters = dto.parameterBinding.map(parameter => ({ name: parameter.canonicalId, displayName: parameter.displayName,
    escaped: parameter.escaped, kind: "parameter", local: false, expression: parameterExpression(parameter.value) }));
  module.portOrder = dto.ports.map(port => port.canonicalId);
  module.ports = dto.ports.map(port => ({ ...declaration(port), direction: port.direction }));
  const portNames = new Set(module.portOrder);
  module.nets = dto.nets.map(net => ({ ...declaration(net), declaredKind: net.declaredKind || (portNames.has(net.canonicalId) ? "port" : "wire") }));
  const netNames = new Set(module.nets.map(net => net.name));
  // Netlist IR expects port declarations to also have signal declarations.
  for (const port of dto.ports) if (!netNames.has(port.canonicalId)) module.nets.push({ ...declaration(port), declaredKind: "port" });
  const connections = new Map();
  for (const connection of dto.connections) {
    if (!connections.has(connection.cellId)) connections.set(connection.cellId, new Map());
    connections.get(connection.cellId).set(connection.pinId, connection.signal);
  }
  module.cells = dto.cells.map(cell => ({ instance: cell.canonicalId, instanceDisplayName: cell.displayName, escaped: cell.escaped,
    ...(cell.sourceRef && { providerObjectRef: cell.sourceRef }),
    type: cell.isHinst ? cell.moduleName : cell.type, typeDisplayName: cell.type, isHinst: cell.isHinst,
    providerCellType: cell.type, ...(cell.blackbox !== undefined ? { blackbox: cell.blackbox } : {}),
    parameterBinding: cell.parameterBinding,
    ...(cell.parameterBinding.length ? { parameterOverrides: { kind: "named", entries: cell.parameterBinding.map(parameter => ({
      name: parameter.canonicalId, displayName: parameter.displayName, escaped: parameter.escaped, expression: parameterExpression(parameter.value)
    })) } } : {}),
    pins: cell.pins.map(pin => pinFromDto(pin, connections.get(cell.canonicalId)?.get(pin.canonicalId) ?? null)) }));
  module.assigns = dto.assigns.map(assign => {
    const lhsConnection = signalFromDto(assign.lhs), rhsConnection = signalFromDto(assign.rhs);
    return { canonicalId: assign.canonicalId, displayName: assign.displayName, escaped: assign.escaped,
      lhs: lhsConnection.name || "", lhsDisplayName: lhsConnection.displayName || "",
      rhs: rhsConnection.name || rhsConnection.text || "", rhsDisplayName: rhsConnection.displayName || rhsConnection.text || "",
      ...(rhsConnection.kind === "literal" ? { rhsKind: "literal" } : {}), lhsConnection, rhsConnection };
  });
  module.diagnostics = [...dto.diagnostics];
  return module;
}

function graphFacts(dto) {
  return Object.freeze({ cellPinDirections: Object.freeze(Object.fromEntries(dto.cells.map(cell => [cell.canonicalId,
    Object.freeze(Object.fromEntries(cell.pins.map(pin => [pin.canonicalId, pin.direction])))]))) });
}

function declaration(value) {
  return { name: value.canonicalId, displayName: value.displayName, escaped: value.escaped,
    ...(value.sourceRef && { providerObjectRef: value.sourceRef }),
    ...(value.range ? { range: { ...value.range, width: Math.abs(value.range.msb - value.range.lsb) + 1 } } : {}),
    signalSpan: value.signalSpan };
}

function pinFromDto(pin, signal) {
  const connection = signal && signalFromDto(signal);
  return { pin: pin.canonicalId, pinDisplayName: pin.displayName, escaped: pin.escaped, direction: pin.direction,
    ...(pin.range ? { range: { ...pin.range } } : {}), net: connection?.name || connection?.text || "",
    netDisplayName: connection?.displayName || connection?.text || "",
    ...(connection?.kind === "literal" ? { netKind: "literal" } : {}),
    ...(connection ? { connection } : {}) };
}

function signalFromDto(signal) {
  if (signal.kind === "constant") return { kind: "literal", text: `${signal.bits.length}'b${signal.bits}` };
  if (signal.kind === "concat") return { kind: "concat", items: signal.items.map(signalFromDto) };
  if (signal.kind === "repeat") return { kind: "repeat", count: parameterExpression(signal.count), item: signalFromDto(signal.item) };
  const span = signal.signalSpan;
  const selector = !span ? null : span.left === span.right ? { kind: "bit", index: span.left } : { kind: "range", left: span.left, right: span.right };
  const suffix = !selector ? "" : selector.kind === "bit" ? `[${selector.index}]` : `[${selector.left}:${selector.right}]`;
  return { kind: "reference", name: signal.canonicalId + suffix, displayName: signal.displayName + suffix,
    rootName: signal.canonicalId, rootDisplayName: signal.displayName, escaped: signal.escaped, escapedRoot: signal.escaped,
    ...(selector ? { selector } : {}) };
}

function parameterExpression(value) {
  const spelling = typeof value === "boolean" ? (value ? "1'b1" : "1'b0") : String(value);
  return /^-[0-9]+$/.test(spelling)
    ? { kind: "unary", operator: "-", value: { kind: "literal", text: spelling.slice(1) } }
    : { kind: "literal", text: spelling };
}
