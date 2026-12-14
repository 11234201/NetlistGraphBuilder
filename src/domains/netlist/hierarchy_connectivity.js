import { PriorityQueue } from "../../foundation/priority_queue.js";
import { inferCellKind } from "../../infer/defaultCellRules.js";
import { builtinCellTitle } from "../../infer/builtin_cells.js";
import { createModuleConnectionResolver, getPinConnectionStructure } from "../../netlist/connection_resolver.js";
import { createModuleParameterEnvironment } from "../../netlist/parameter_occurrence.js";
import { lowerGraphExpressions } from "../../netlist/expression_graph.js";
import { lowerAlwaysBlocks } from "../../netlist/always_graph.js";
import { evidencedDirection, resolveGraphCellSemantics } from "../../netlist/graph_operator_profiles.js";
import { isWritableSignalSequence } from "../../netlist/connection_sequences.js";

import { resolveCellPinFormalWidth } from "../../infer/cell_semantics.js";
import { mergeProviderGraphOverrides } from "./provider_ir_adapter.js";

export const DEFAULT_HIERARCHY_CONE_LIMITS = Object.freeze({
  faninDepth: 3,
  fanoutDepth: 3,
  maximumVisibleNodes: 512,
  maximumFrontier: 1024
});
const templateRegistries = new WeakMap();
const templateVariantDetails = new WeakMap();
const maximumCachedOccurrenceVariants = 1024;

/**
 * Builds immutable, local connectivity templates. Templates intentionally keep
 * parser objects out of the query result; a query only exposes canonical names
 * and occurrence paths.
 */
export function buildModuleConnectivityTemplates(design, options = {}) {
  const templates = new Map();
  const registry = { design, options: { ...options }, templates, variants: new Map() };
  templateRegistries.set(templates, registry);
  rebuildTemplateRegistry(registry);
  return templates;
}

export function getOccurrenceConnectivityTemplate(templates, rootModuleName, occurrencePath = []) {
  refreshTemplateRegistry(templates);
  return resolveOccurrenceContext(templates, rootModuleName, normalizeOccurrencePath(occurrencePath))?.template || null;
}

// Query readers share the template registry's occurrence elaboration and its
// parameter bindings. Inspect the registry once at the start of the query.
export function createHierarchyOccurrenceReader(templates, rootModuleName) {
  refreshTemplateRegistry(templates);
  const occurrences = new Map();
  return occurrencePath => {
    const key = JSON.stringify(occurrencePath);
    if (!occurrences.has(key)) {
      occurrences.set(key, resolveOccurrenceContext(templates, rootModuleName, occurrencePath));
    }
    return occurrences.get(key);
  };
}

export function getHierarchyTemplatePathFacts(template) {
  return templateVariantDetails.get(template)?.pathFacts || null;
}

function buildSameSourceModuleMap(modules) {
  const map = new Map();
  for (const module of modules) {
    if (!module?.sourceFile) continue;
    const rawName = module.originalName || module.name;
    map.set(`${module.sourceFile}::${rawName}`, module);
    map.set(`${module.sourceFile}::${module.name}`, module);
  }
  return map;
}

function prepareHierarchyResolvers(module, moduleByName, options, sameSourceMap, parameterEnvironment) {
  const plan = options.hierarchyDetailPlan || buildHierarchyDetailPlan([...new Set([module, ...moduleByName.values()])], moduleByName, sameSourceMap);
  const plannedDetail = new Set([...(plan.get(module) || plan.get(options.sourceModule) || []), ...(options.forceDetailedSignals || [])]);
  const useLogicalConstants = (options.operatorProfiles || options.cellConfig?.operatorProfiles)?.logicalConstants === true;
  const resolverOptions = { parameterEnvironment, maximumMaterializedBits: options.maximumMaterializedBits, useLogicalConstants };
  let resolver = createModuleConnectionResolver(module, { ...resolverOptions, forceDetailedSignals: plannedDetail });
  const childBindings = new Map(), parents = new Map(), detailSeeds = new Set(plannedDetail);
  const find = name => {
    if (!parents.has(name)) parents.set(name, name);
    let root = name;
    while (parents.get(root) !== root) root = parents.get(root);
    while (parents.get(name) !== name) { const next = parents.get(name); parents.set(name, root); name = next; }
    return root;
  };
  for (const cell of [...(module.cells || [])].toSorted(compareNamed)) {
    if (cell.expressionOperator) continue;
    const childModule = (module.sourceFile && sameSourceMap?.get(`${module.sourceFile}::${cell.type}`)) || moduleByName.get(cell.type);
    if (!childModule) continue;
    const environment = createModuleParameterEnvironment(childModule, cell, parameterEnvironment);
    const binding = { module: childModule, environment, ports: new Map((childModule.ports || []).map(port => [port.name, port])),
      resolver: createModuleConnectionResolver(childModule, { parameterEnvironment: environment, maximumMaterializedBits: options.maximumMaterializedBits,
        useLogicalConstants, forceDetailedSignals: plan.get(childModule) }),
      roots: new Set(), forceDetailedSignals: new Set(plan.get(childModule) || []) };
    let detail = false;
    for (const pin of cell.pins || []) {
      const formal = binding.ports.get(pin.pin);
      if (!formal) continue;
      const actualWidth = resolver.getPinWidth(pin), formalWidth = binding.resolver.getPortSequence(formal).width;
      if (!(actualWidth > 1 || formalWidth > 1)) continue;
      for (const root of sequenceRoots(resolver.getPinSequence(pin))) binding.roots.add(root);
      const actual = resolver.getPinEndpoints(pin), child = binding.resolver.getPortEndpoints(formal);
      detail ||= actual.length > 1 || child.length > 1 || actual.some(endpoint => endpoint.bitIndex !== undefined) || child.some(endpoint => endpoint.bitIndex !== undefined);
    }
    const roots = [...binding.roots].toSorted(compareValues);
    for (const root of roots) {
      const left = find(roots[0]), right = find(root);
      parents.set(left < right ? right : left, left < right ? left : right);
    }
    if (detail) for (const root of roots) detailSeeds.add(root);
    childBindings.set(cell, binding);
  }
  const detailedGroups = new Set([...detailSeeds].map(find)), forceDetailedSignals = new Set(detailSeeds);
  for (const root of parents.keys()) if (detailedGroups.has(find(root))) forceDetailedSignals.add(root);
  if (forceDetailedSignals.size) resolver = createModuleConnectionResolver(module, { ...resolverOptions, forceDetailedSignals });
  for (const [cell, binding] of childBindings) {
    if (![...binding.roots].some(root => forceDetailedSignals.has(root))) continue;
    for (const port of binding.module.ports || []) if (binding.resolver.getPortSequence(port).width > 1) binding.forceDetailedSignals.add(port.name);
    if (binding.forceDetailedSignals.size) binding.resolver = createModuleConnectionResolver(binding.module, {
      parameterEnvironment: binding.environment, maximumMaterializedBits: options.maximumMaterializedBits,
      useLogicalConstants, forceDetailedSignals: binding.forceDetailedSignals
    });
  }
  return { resolver, childBindings };
}

function sequenceRoots(sequence, roots = new Set(), depth = 0) {
  if (!sequence || depth > 128) return roots;
  if (sequence.kind === "reference") roots.add(sequence.rootName || sequence.name);
  if (sequence.items) for (const item of sequence.items) sequenceRoots(item, roots, depth + 1);
  if (sequence.item) sequenceRoots(sequence.item, roots, depth + 1);
  return roots;
}

// Projection demand flows through source module boundaries without expanding
// occurrences. Union/find over source signal roots handles deep/recursive
// hierarchies once; it is not a retry loop over instantiated graphs.
function buildHierarchyDetailPlan(modules, moduleByName, sameSourceMap) {
  const parents = new Map(), seeds = new Set(), rootsByModule = new Map();
  const key = (module, root) => {
    if (!rootsByModule.has(module)) rootsByModule.set(module, new Set());
    rootsByModule.get(module).add(root);
    return JSON.stringify([module.name, root]);
  };
  const find = value => {
    if (!parents.has(value)) parents.set(value, value);
    let root = value;
    while (parents.get(root) !== root) root = parents.get(root);
    while (parents.get(value) !== value) { const next = parents.get(value); parents.set(value, root); value = next; }
    return root;
  };
  const join = values => {
    if (!values.length) return;
    for (const value of values) { const a = find(values[0]), b = find(value); parents.set(a < b ? b : a, a < b ? a : b); }
  };
  const read = (module, syntax, forced = false, depth = 0) => {
    const roots = new Set();
    if (!syntax || depth > 128) return roots;
    if (syntax.kind === "reference" && !syntax.literal) {
      const root = syntax.rootName || syntax.name;
      if (root) { const id = key(module, root); roots.add(id); if (forced || syntax.selector) seeds.add(id); }
    } else if (syntax.kind === "concat") {
      for (const item of syntax.items || []) for (const root of read(module, item, true, depth + 1)) roots.add(root);
    } else if (["group", "select", "repeat", "cast"].includes(syntax.kind)) {
      for (const root of read(module, syntax.item || syntax.value, forced || syntax.kind === "select" || syntax.kind === "repeat", depth + 1)) roots.add(root);
    } else if (syntax.kind === "unsupported" && syntax.expression) {
      for (const root of read(module, syntax.expression, forced, depth + 1)) roots.add(root);
    } else if (syntax.kind === "unary" || syntax.kind === "binary" || syntax.kind === "ternary") {
      const operands = syntax.kind === "unary" ? [syntax.value] : syntax.kind === "binary" ? [syntax.left, syntax.right]
        : [syntax.condition, syntax.thenValue, syntax.elseValue];
      for (const operand of operands) for (const root of read(module, operand, forced, depth + 1)) roots.add(root);
    }
    return roots;
  };
  for (const module of modules) {
    for (const port of module.ports || []) key(module, port.name);
    for (const assign of module.assigns || []) join([...read(module, assign.lhsConnection || { kind: "reference", name: assign.lhs }),
      ...read(module, assign.rhsConnection || { kind: "reference", name: assign.rhs, literal: assign.rhsKind === "literal" })]);
    for (const assign of module.unsupportedAssigns || []) {
      read(module, assign.lhsConnection); read(module, assign.rhsConnection);
    }
    for (const cell of module.cells || []) {
      const child = (module.sourceFile && sameSourceMap?.get(`${module.sourceFile}::${cell.type}`)) || moduleByName.get(cell.type);
      const ports = new Set((child?.ports || []).map(port => port.name));
      for (const pin of cell.pins || []) {
        const actual = [...read(module, getPinConnectionStructure(pin))];
        if (child && ports.has(pin.pin)) join([...actual, key(child, pin.pin)]);
      }
    }
  }
  const detailed = new Set([...seeds].map(find)), plan = new Map();
  for (const [module, roots] of rootsByModule) plan.set(module, new Set([...roots].filter(root => detailed.has(find(key(module, root))))));
  return plan;
}

function effectivePortRange(port, resolver, endpointsByRoot) {
  const projected = endpointsByRoot.get(port.name);
  if (projected?.range) return { ...projected.range };
  const sequence = resolver.getPortSequence(port);
  if (sequence.kind === "reference" && !sequence.scalar && Number.isSafeInteger(sequence.width)) return { msb: sequence.left, lsb: sequence.right, width: sequence.width };
  return port.range ? { ...port.range } : null;
}

function rebuildTemplateRegistry(registry) {
  const modules = [...(registry.design?.modules || [])];
  registry.moduleArray = registry.design?.modules;
  registry.moduleByName = new Map(modules.map(module => [module.name, module]));
  registry.sameSourceMap = buildSameSourceModuleMap(modules);
  registry.detailPlan = buildHierarchyDetailPlan(modules, registry.moduleByName, registry.sameSourceMap);
  registry.defaults = new Map(); registry.variants.clear(); registry.templates.clear();
  registry.snapshots = new Map(modules.map(module => [module, moduleSnapshot(module)]));
  for (const module of modules.toSorted(compareNamed)) {
    const environment = createModuleParameterEnvironment(module);
    const template = createModuleConnectivityTemplate(module, registry.moduleByName,
      { ...registry.options, hierarchyDetailPlan: registry.detailPlan, parameterEnvironment: environment }, registry.sameSourceMap);
    registry.templates.set(module.name, template);
    registry.defaults.set(module.name, { module, environment, template });
  }
}

function moduleSnapshot(module) {
  return ["ports", "nets", "cells", "assigns", "unsupportedAssigns", "alwaysBlocks", "parameters"].flatMap(key => [module[key], module[key]?.length || 0]);
}

function refreshTemplateRegistry(templates, options = {}) {
  const registry = templateRegistries.get(templates);
  if (!registry) return;
  let changed = registry.moduleArray !== registry.design?.modules || registry.snapshots.size !== (registry.design?.modules?.length || 0);
  for (const key of ["cellConfig", "cellLibrary", "graphOverrides", "builtinCellRecognition", "maximumMaterializedBits", "operatorProfiles"]) {
    if (Object.hasOwn(options, key) && options[key] !== registry.options[key]) { registry.options[key] = options[key]; changed = true; }
  }
  for (const module of registry.design?.modules || []) {
    const previous = registry.snapshots.get(module), current = moduleSnapshot(module);
    if (!previous || current.some((value, index) => value !== previous[index])) { changed = true; break; }
  }
  if (changed) rebuildTemplateRegistry(registry);
}

export function createModuleConnectivityTemplate(module, moduleByName = new Map(), options = {}, sameSourceMap = null) {
  const graphOverrides = mergeProviderGraphOverrides(module, options.graphOverrides);
  const sourceModule = module;
  const parameterEnvironment = options.parameterEnvironment || createModuleParameterEnvironment(module);
  let prepared = prepareHierarchyResolvers(module, moduleByName, options, sameSourceMap, parameterEnvironment);
  let resolver = prepared.resolver, childBindings = prepared.childBindings;
  const alwaysLowered = lowerAlwaysBlocks(module, { resolver });
  if (alwaysLowered) {
    module = alwaysLowered.module;
    prepared = prepareHierarchyResolvers(module, moduleByName, { ...options, sourceModule }, sameSourceMap, parameterEnvironment);
    resolver = prepared.resolver; childBindings = prepared.childBindings;
  }
  let netRanges = new Map((module.nets || []).filter(net => net.range).map(net => [net.name, net.range]));
  const getSemantics = (cell, directionsOnly) => resolveGraphCellSemantics(cell, resolver, {
    ...options, moduleDefinition: childBindings.get(cell)?.module || null, netRanges,
    overrides: graphOverrides?.cellPinDirections?.[cell.instance] || {}
  }, directionsOnly);
  const lowered = lowerGraphExpressions(module, { resolver,
    resolveInput(cell, pin) {
      const semantics = getSemantics(cell, true);
      const { pinDirections, kind } = semantics;
      const direction = pinDirections[pin.pinDisplayName || pin.pin];
      const evidence = evidencedDirection(direction, kind, pin.pin);
      const binding = childBindings.get(cell), formal = binding?.ports.get(pin.pin);
      const derivedPort = cell.expressionOperator?.ports?.find((port) => port.name === pin.pin);
      return { direction: evidence,
        connectionWidth: formal ? binding.resolver.getPortSequence(formal).width
          : derivedPort?.formalWidth ?? derivedPort?.connectionWidth ?? resolveCellPinFormalWidth(semantics, pin.pin) };
    } });
  if (lowered) {
    module = lowered.module;
    prepared = prepareHierarchyResolvers(module, moduleByName, { ...options, sourceModule }, sameSourceMap, parameterEnvironment);
    resolver = prepared.resolver; childBindings = prepared.childBindings;
    netRanges = new Map((module.nets || []).filter(net => net.range).map(net => [net.name, net.range]));
  }
  const templateDiagnostics = [...(lowered?.diagnostics || alwaysLowered?.diagnostics || [])];
  const portEndpoints = (module.ports || []).flatMap(port => resolver.getPortEndpoints(port));
  const endpointsByRoot = new Map();
  for (const endpoint of portEndpoints) {
    const root = endpoint.parentName || endpoint.rootName || endpoint.name;
    if (!endpointsByRoot.has(root)) endpointsByRoot.set(root, endpoint);
  }
  const ports = [...(module?.ports || [])].toSorted(compareNamed).map((port) => ({
    name: port.name,
    displayName: port.displayName || port.name,
    direction: normalizeDirection(port.direction),
    range: effectivePortRange(port, resolver, endpointsByRoot),
    width: resolver.getPortSequence(port).width
  }));
  const portByName = new Map(ports.map((port) => [port.name, port]));
  const portNetNames = new Map();
  const signalNetNames = new Map();
  const references = new Map(), portsByNet = new Map(), rootsBySignalId = new Map(), leafSemantics = new Map();
  const uncertainPins = new Map(), childNets = new WeakMap(), pinPositions = new WeakMap(), invalidOutputs = new WeakSet();
  const rememberReference = reference => {
    if (!reference?.name || reference.unresolved) return;
    const root = reference.rootName || reference.name;
    if (!signalNetNames.has(root)) {
      signalNetNames.set(root, new Set());
      rootsBySignalId.set(resolver.getSignalId(root), root);
    }
    signalNetNames.get(root).add(reference.name);
    if (!references.has(reference.name)) references.set(reference.name, reference);
  };
  for (const endpoint of portEndpoints) {
    rememberReference(endpoint);
    if (!endpoint.unresolved) portsByNet.set(endpoint.name, endpoint);
    const root = endpoint.parentName || endpoint.rootName || endpoint.name;
    if (!portNetNames.has(root)) portNetNames.set(root, []);
    if (!endpoint.unresolved) portNetNames.get(root).push(endpoint.name);
    if (!portByName.has(endpoint.name)) portByName.set(endpoint.name, endpoint);
  }
  const cells = [...(module?.cells || [])].toSorted(compareNamed).map((cell) => {
    const binding = childBindings.get(cell);
    const childModule = binding?.module || null;
    const semantics = getSemantics(cell);
    if (!childModule && (semantics.libraryCell || semantics.builtinCell)) leafSemantics.set(cell.instance, semantics);
    const { operatorInfo, dependencyModel } = semantics;
    if (semantics.diagnostics.length && templateDiagnostics.length < 200) {
      templateDiagnostics.push(...semantics.diagnostics.slice(0, 200 - templateDiagnostics.length));
    }
    const pins = [...(cell.pins || [])].flatMap((pin) => {
      const pinName = pin.pin;
      const rule = semantics.pinDirections[pin.pinDisplayName || pinName];
      if (["power", "internal"].includes(rule?.role)) return [];
      const childPort = binding?.ports.get(pinName);
      const direction = normalizeDirection(rule?.direction);
      const directionEvidence = evidencedDirection(rule, semantics.kind, pinName);
      const references = resolver.getPinEndpoints(pin);
      references.forEach(rememberReference);
      const childReferences = childPort ? binding.resolver.getPortEndpoints(childPort) : [];
      const actualWidth = resolver.getPinWidth(pin);
      const formalWidth = childPort ? binding.resolver.getPortSequence(childPort).width
        : pin.expressionConnection ? resolveCellPinFormalWidth(semantics, pinName) : null;
      const widthMatches = !childPort || Number.isSafeInteger(actualWidth) && actualWidth === formalWidth;
      const actualSequence = resolver.getPinSequence(pin);
      const invalidOutput = ["output", "inout"].includes(direction) && actualSequence.width > 0 &&
        !actualSequence.reason && !isWritableSignalSequence(actualSequence);
      if (childPort && !widthMatches && templateDiagnostics.length < 200) templateDiagnostics.push({
        code: "hierarchy-port-width-mismatch", severity: "warning", partial: true, operation: "netlist.hierarchy.connectivity",
        moduleName: module.name, instance: cell.instance, pin: pinName, actualWidth, formalWidth,
        message: `Unverified port width at ${cell.instance}.${pinName}`, ...(cell.span ? { span: cell.span } : {})
      });
      return (references.length ? references : [{ name: "", displayName: "" }]).map((reference) => {
        const sequenceIndex = reference.sequenceIndex ?? 0;
        const childReference = childReferences[sequenceIndex];
        const descriptor = {
          name: pinName,
          rawName: pinName,
          displayName: pin.pinDisplayName || pinName,
          slot: reference.pin || pin.pinDisplayName || pinName,
          net: reference.unresolved ? "" : reference.name,
          netDisplayName: reference.displayName,
          direction,
          directionVerified: directionEvidence !== "unknown",
          ...(rule?.role ? { role: rule.role, roleSource: rule.roleSource || rule.source } : {}),
          ...(rule?.source ? { directionSource: rule.source } : {}),
          ...(reference.connectionIssue ? { connectionIssue: reference.connectionIssue } : {}),
          childPortName: childPort?.name || null,
          actualWidth,
          formalWidth,
          childNet: widthMatches && childReferences.length === references.length &&
            childReferences[reference.sequenceIndex ?? 0]?.width === reference.width &&
            !childReferences[reference.sequenceIndex ?? 0]?.unresolved
            ? childReferences[reference.sequenceIndex ?? 0]?.name || null : null,
          unresolved: Boolean(reference.unresolved)
        };
        if (widthMatches && !reference.connectionRepetitions && childReference &&
            (childReference.sequenceIndex ?? 0) === sequenceIndex &&
            childReference.width === reference.width && !childReference.unresolved) {
          childNets.set(descriptor, childReference.name);
        }
        if (reference.sequenceIndex !== undefined) pinPositions.set(descriptor, reference.sequenceIndex);
        if (invalidOutput) invalidOutputs.add(descriptor);
        if (reference.name && (directionEvidence === "unknown" || direction === "inout" || invalidOutput)) {
          if (!uncertainPins.has(reference.name)) uncertainPins.set(reference.name, []);
          uncertainPins.get(reference.name).push({ instance: cell.instance, pin: descriptor,
            code: invalidOutput ? "invalid-output-connection" : "unknown-pin-direction" });
        }
        return descriptor;
      });
    }).toSorted((left, right) => compareNamed(left, right) || compareValues(left.net, right.net));
    return {
      instance: cell.instance,
      displayName: cell.instanceDisplayName || cell.instance,
      type: cell.type,
      childModuleName: childModule?.name || null,
      ...(cell.blackbox === true ? { blackbox: true } : {}),
      semantics: Object.freeze({ ...semantics.kind, dependencyModel, ...(semantics.builtinCell && semantics.kind.source === "builtin"
        ? { category: semantics.builtinCell.category, title: builtinCellTitle(semantics.builtinCell) } : {}) }),
      ...(operatorInfo ? { operatorInfo } : {}),
      pins
    };
  });
  const cellByInstance = new Map(cells.map((cell) => [cell.instance, cell]));
  const connections = new Map();
  const ensureNet = (net) => {
    if (!net) return null;
    if (!connections.has(net)) connections.set(net, { drivers: [], loads: [] });
    return connections.get(net);
  };
  const addConnection = (net, direction, endpoint) => {
    const connection = ensureNet(net);
    if (!connection || direction === "unknown") return;
    const collection = direction === "output" ? connection.drivers : connection.loads;
    collection.push(endpoint);
    if (direction === "inout") {
      connection.drivers.push(endpoint);
      connection.loads.push(endpoint);
    }
  };

  for (const port of portEndpoints) {
    if (port.unresolved) continue;
    const endpoint = {
      kind: "port",
      localId: port.name,
      terminalId: port.name,
      direction: port.direction
    };
    // A module input drives its local net; a module output loads it. This is
    // the inverse of a cell pin's direction from the containing module's view.
    if (port.direction === "input") addConnection(port.name, "output", endpoint);
    else if (port.direction === "output") addConnection(port.name, "input", endpoint);
    else addConnection(port.name, "inout", endpoint);
  }

  for (const cell of cells) {
    for (const pin of cell.pins) {
      addConnection(pin.net, pin.direction, {
        kind: "cell",
        localId: cell.instance,
        terminalId: pin.slot || pin.name,
        pin: pin.name,
        slot: pin.slot || pin.name,
        direction: pin.direction,
        childModuleName: cell.childModuleName,
        childPortName: pin.childPortName,
        childNet: pin.childNet,
        actualWidth: pin.actualWidth,
        formalWidth: pin.formalWidth
      });
    }
  }

  for (const assign of [...(module?.assigns || [])].toSorted((left, right) =>
    compareValues(`${left.lhs}:${left.rhs}`, `${right.lhs}:${right.rhs}`)
  )) {
    const pairs = resolver.getAssignEndpoints(assign);
    for (const [index, pair] of pairs.entries()) {
      if (!pair.lhs || !pair.rhs || pair.unresolved || pair.lhs.unresolved || pair.rhs.unresolved) continue;
      rememberReference(pair.lhs); rememberReference(pair.rhs);
      const sourceId = `${assign.lhs}:${assign.rhs}`;
      const localId = pairs.length === 1 ? sourceId : `${sourceId}:${pair.lhs.name}:${pair.rhs.name}:${index}`;
      addConnection(pair.rhs.name, "input", {
        kind: "assign", localId, terminalId: "I", direction: "input", aliasNet: pair.lhs.name
      });
      addConnection(pair.lhs.name, "output", {
        kind: "assign", localId, terminalId: "Z", direction: "output", aliasNet: pair.rhs.name
      });
    }
  }

  const normalizedConnections = new Map();
  for (const net of [...connections.keys()].toSorted(compareValues)) {
    const connection = connections.get(net);
    normalizedConnections.set(net, Object.freeze({
      drivers: Object.freeze(uniqueEndpoints(connection.drivers)),
      loads: Object.freeze(uniqueEndpoints(connection.loads))
    }));
  }

  const template = Object.freeze({
    moduleName: module.name,
    moduleDisplayName: module.displayName || module.name,
    ports: Object.freeze(ports.map((port) => Object.freeze(port))),
    portEndpoints: Object.freeze(portEndpoints.map(port => Object.freeze({ ...port }))),
    portNetNames,
    signalNetNames,
    portByName,
    cells: Object.freeze(cells.map((cell) => Object.freeze({
      ...cell,
      pins: Object.freeze(cell.pins.map((pin) => Object.freeze(pin)))
    }))),
    cellByInstance,
    nets: Object.freeze([...normalizedConnections.keys()]),
    connections: normalizedConnections,
    diagnostics: Object.freeze([...resolver.diagnostics, ...templateDiagnostics])
  });
  templateVariantDetails.set(template, {
    childForceDetailedSignals: new Map([...childBindings].map(([cell, binding]) =>
      [cell.instance, binding.forceDetailedSignals])),
    pathFacts: { references, portsByNet, rootsBySignalId, leafSemantics, uncertainPins, childNets, pinPositions, invalidOutputs,
      getSignalId: resolver.getSignalId }
  });
  return template;
}

/**
 * Traverses a cell/net/port without flattening the design. Crossing a module
 * port and its hinst terminal costs zero logical depth; visiting a real logic
 * cell costs one. The result is suitable for a later graph projection and is
 * deliberately independent from parser array order.
 */
export function analyzeHierarchicalCone(design, root, options = {}) {
  const templates = options.templates || buildModuleConnectivityTemplates(design, options);
  refreshTemplateRegistry(templates, options);
  const limits = normalizeLimits(options);
  const rootModuleName = root?.rootModuleName || root?.moduleName;
  const rootPath = normalizeOccurrencePath(root?.occurrencePath);
  const context = resolveOccurrenceContext(templates, rootModuleName, rootPath);
  const result = createResult(root, rootModuleName, rootPath, limits);
  if (!context) {
    result.partial = true;
    result.diagnostics.push(diagnostic("missing-occurrence", `Unknown occurrence ${rootModuleName || "-"}`));
    return finalizeResult(result);
  }
  appendTemplateDiagnostics(result, context);
  if (root?.moduleName && root.moduleName !== context.moduleName) {
    result.partial = true;
    result.diagnostics.push(diagnostic("occurrence-module-mismatch", `${root.moduleName} at ${rootPath.join("/") || "$"}`));
    return finalizeResult(result);
  }

  const directions = normalizeDirections(options.direction);
  const queues = new PriorityQueue(compareStates);
  seedRoot(result, queues, context, root, directions, limits, templates);
  const visited = new Map();

  while (queues.size > 0) {
    const state = queues.pop();
    const visitKey = `${state.occurrenceKey}|${state.net}|${state.direction}`;
    const previousDepth = visited.get(visitKey);
    if (previousDepth !== undefined && previousDepth <= state.depth) {
      connectContinuation(result, state, result.nodeById.get(nodeKeyFromState(state)));
      continue;
    }
    visited.set(visitKey, state.depth);
    if (state.depth > state.depthLimit) {
      addBoundary(result, state, "depth-limit");
      continue;
    }
    visitNet(result, queues, state, templates, limits);
  }

  return finalizeResult(result);
}

/** Analyze multiple occurrence-aware roots as one bounded hierarchical cone. */
export function analyzeHierarchicalCones(design, roots, options = {}) {
  const normalizedRoots = (Array.isArray(roots) ? roots : [roots]).filter(Boolean);
  if (normalizedRoots.length <= 1) return analyzeHierarchicalCone(design, normalizedRoots[0] || null, options);
  const maximumVisibleNodes = normalizeLimit(
    options.maximumVisibleNodes ?? options.maxNodes,
    DEFAULT_HIERARCHY_CONE_LIMITS.maximumVisibleNodes,
    1
  );
  const templates = options.templates || buildModuleConnectivityTemplates(design, options);
  const results = normalizedRoots.map((root) => analyzeHierarchicalCone(design, root, {
    ...options,
    templates,
    maximumVisibleNodes
  }));
  return finalizeMergedResult(results, normalizedRoots, maximumVisibleNodes);
}

/** Project a bounded hierarchical query while retaining occurrence identity. */
export function projectHierarchicalCone(result, options = {}) {
  const documentId = options.documentId || "hierarchy:projection";
  const nodes = (result?.nodes || []).map((node) => ({
    id: node.id,
    kind: node.kind,
    label: node.label || node.localId,
    moduleName: node.moduleName,
    localId: node.localId,
    direction: node.direction || null,
    type: node.type || null,
    semantics: node.semantics || null,
    ...(node.operatorInfo ? { operatorInfo: node.operatorInfo, cellClass: node.operatorInfo.cellClass } : {}),
    occurrencePath: [...(node.occurrencePath || [])],
    ref: {
      documentId,
      unitId: node.moduleName,
      kind: node.kind === "cell" ? "cell" : node.kind,
      localId: node.localId,
      ...(node.occurrencePath?.length ? { occurrencePath: [...node.occurrencePath] } : {})
    }
  }));
  const nodeIds = new Set(nodes.map((node) => node.id));
  const edges = (result?.links || []).filter((link) => nodeIds.has(link.source) && nodeIds.has(link.target)).map((link) => ({
    id: JSON.stringify([link.source, link.target, link.relation]),
    source: link.source,
    target: link.target,
    relation: link.relation,
    depth: link.depth
  }));
  return {
    view: { mode: "hierarchical-cone", root: result?.root || null },
    nodes,
    edges,
    diagnostics: [...(result?.diagnostics || [])],
    truncated: Boolean(result?.truncated),
    partial: Boolean(result?.partial),
    hiddenNodeCount: Number(result?.hiddenNodeCount) || 0
  };
}

/**
 * Adapt a hierarchical projection to the renderer-neutral graph contract used
 * by the regular measure/layout/Scene pipeline. Net nodes become explicit hubs;
 * this keeps occurrence identity visible without flattening the source design.
 */
export function projectHierarchicalRenderGraph(result, options = {}) {
  const projection = projectHierarchicalCone(result, options);
  const renderId = (node) => {
    const path = (node.occurrencePath || []).map(encodeURIComponent);
    const id = [...path, encodeURIComponent(node.localId)].join("/");
    return (node.kind === "net" ? "hub" : node.kind) + ":" + id;
  };
  const idMap = new Map(projection.nodes.map((node) => [node.id, renderId(node)]));
  const nodes = projection.nodes.map((node) => {
    const id = idMap.get(node.id);
    if (node.kind === "net") {
      return {
        ...node,
        id,
        kind: "hub",
        label: node.label,
        title: "NET",
        subtitle: node.moduleName,
        ref: { ...node.ref, kind: "net" }
      };
    }
    if (node.kind === "port") {
      const kind = node.direction === "output" ? "output" : "input";
      return { ...node, id, kind, title: kind.toUpperCase(), ref: { ...node.ref, kind } };
    }
    if (node.kind === "cell") {
      const inferred = node.semantics || inferCellKind(node.type || node.label);
      return {
        ...node,
        id,
        gateKind: inferred.kind,
        inferenceSource: inferred.source,
        ...(inferred.naming ? { namingInference: inferred.naming } : {}),
        title: inferred.title || (inferred.kind === "operator" && node.operatorInfo?.family) || inferred.kind.toUpperCase(),
        subtitle: node.type || node.moduleName,
        pinDirections: { IN: { direction: "input", role: "data" }, OUT: { direction: "output", role: "data" } },
        portDescriptors: [
          { pin: "IN", rawPin: "IN", direction: "input", role: "data", side: "left" },
          { pin: "OUT", rawPin: "OUT", direction: "output", role: "data", side: "right" }
        ]
      };
    }
    return { ...node, id };
  });
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const edges = projection.edges.map((edge) => {
    const source = nodeById.get(idMap.get(edge.source));
    const target = nodeById.get(idMap.get(edge.target));
    const net = source?.kind === "hub" ? source.label : target.label;
    return {
      id: edge.id,
      source: idMap.get(edge.source),
      target: idMap.get(edge.target),
      net,
      sourcePin: "OUT",
      targetPin: "IN",
      sourceRole: "source",
      targetRole: "target",
      relation: edge.relation,
      depth: edge.depth
    };
  });
  return {
    ...projection,
    nodes,
    edges,
    stats: {
      ports: nodes.filter((node) => node.kind === "input" || node.kind === "output").length,
      nets: nodes.filter((node) => node.kind === "hub").length,
      cells: nodes.filter((node) => node.kind === "cell").length,
      assigns: nodes.filter((node) => node.kind === "assign").length
    }
  };
}

function seedRoot(result, queues, context, root, directions, limits, templates) {
  const template = context.template;
  const rootKind = root?.kind || "net";
  const rootId = root?.localId || root?.name;
  if (rootKind === "cell") {
    const cell = template.cellByInstance.get(rootId);
    if (!cell) {
      result.partial = true;
      result.diagnostics.push(diagnostic("missing-root", `Cell ${rootId || "-"} is not present`));
      return;
    }
    appendTemplateDiagnostics(result, context, cell.instance);
    addNode(result, context, "cell", cell.instance, null, { label: cell.displayName, type: cell.type });
    for (const direction of directions) {
      const wanted = direction === "fanin" ? ["input", "inout"] : ["output", "inout"];
      for (const pin of cell.pins.filter((item) => wanted.includes(item.direction))) {
        enqueue(queues, result, context, pin.net, direction, 0, direction === "fanin" ? limits.faninDepth : limits.fanoutDepth, {
          from: nodeKey(context, "cell", cell.instance),
          relation: direction,
          terminalId: pin.slot || pin.name
        });
      }
    }
    // A hierarchical instance is also a boundary seed: follow an input port
    // inward for fanout and an output port inward for fanin so the local cone
    // can include real logic inside the child definition.
    if (cell.childModuleName) {
      const childContext = resolveOccurrenceContext(templates, result.rootModuleName, [
        ...context.occurrencePath,
        cell.instance
      ]);
      const childTemplate = childContext?.template;
      if (childTemplate && childContext) {
        for (const pin of cell.pins) {
          const childPort = childTemplate.portByName.get(pin.childPortName || pin.name);
          if (!childPort) continue;
          const inwardDirection = childPort.direction === "input"
            ? "fanout"
            : childPort.direction === "output" ? "fanin" : null;
          if (!inwardDirection || !directions.includes(inwardDirection)) continue;
          if (!pin.childNet) {
            addBoundary(result, { ...context, net: pin.net, direction: inwardDirection, depth: 0 }, "unresolved-child-port", `${cell.instance}.${pin.childPortName}`);
            continue;
          }
          enqueue(queues, result, childContext, pin.childNet || childPort.name, inwardDirection, 0,
            inwardDirection === "fanin" ? limits.faninDepth : limits.fanoutDepth, {
              from: nodeKey(context, "cell", cell.instance),
              relation: "module-boundary",
              moduleAncestry: [...context.moduleAncestry, cell.childModuleName]
            });
        }
      }
    }
    return;
  }

  const netName = rootKind === "port"
    ? template.portByName.get(rootId)?.name || rootId
    : rootId;
  const rootNets = template.connections.has(netName) ? [netName]
    : template.portNetNames?.get(netName) || [...(template.signalNetNames?.get(netName) || [])];
  if (!netName || !rootNets.length) {
    result.partial = true;
    result.diagnostics.push(diagnostic("missing-root", `Net ${netName || "-"} is not present`));
    return;
  }
  addNode(result, context, rootKind === "port" ? "port" : "net", netName, rootKind === "port" ? netName : null);
  for (const direction of directions) {
    for (const net of rootNets) enqueue(queues, result, context, net, direction, 0, direction === "fanin" ? limits.faninDepth : limits.fanoutDepth);
  }
}

function visitNet(result, queues, state, templates, limits) {
  const context = resolveOccurrenceContext(templates, state.rootModuleName, state.occurrencePath);
  if (!context) {
    addBoundary(result, state, "missing-occurrence");
    return;
  }
  appendTemplateDiagnostics(result, context);
  const connection = context.template.connections.get(state.net);
  const netNode = addNode(result, context, "net", state.net, null);
  connectContinuation(result, state, netNode);
  if (!connection) {
    addBoundary(result, state, "missing-net");
    return;
  }
  const boundaryPorts = (context.template.portEndpoints || context.template.ports)
    .filter((port) => port.name === state.net)
    .filter((port) => state.direction === "fanin"
      ? ["output", "inout"].includes(port.direction)
      : ["input", "inout"].includes(port.direction))
    .map((port) => ({
      kind: "port",
      localId: port.name,
      terminalId: port.name,
      direction: port.direction
    }));
  const localEndpoints = state.direction === "fanin" ? connection.drivers : connection.loads;
  const endpoints = uniqueEndpoints([...localEndpoints, ...boundaryPorts]);
  for (const endpoint of endpoints) {
    const endpointNode = addNode(result, context, endpoint.kind, endpoint.localId, endpoint.terminalId, endpoint);
    if (!endpointNode) continue;
    addLink(result, state, endpointNode, state.direction === "fanin" ? "driver" : "load");
    if (endpoint.kind === "cell") {
      followCellEndpoint(result, queues, state, context, endpoint, templates, limits);
    } else if (endpoint.kind === "assign") {
      enqueue(queues, result, context, endpoint.aliasNet, state.direction, state.depth, state.depthLimit, {
        from: endpointNode.id,
        relation: "alias"
      });
    } else if (endpoint.kind === "port") {
      followPortEndpoint(result, queues, state, context, endpoint, templates, limits);
    }
  }
}

/**
 * Preserve the edge that caused a net frontier to be visited. A cell-rooted
 * query used to add the root cell and the next net as disconnected nodes,
 * which made projected cross-occurrence cones lose their entry wire. The
 * traversal direction determines the orientation of this continuation edge;
 * no layout or parser state is involved.
 */
function connectContinuation(result, state, netNode) {
  if (!netNode || !state.from || !result.nodeById.has(state.from)) return;
  const from = result.nodeById.get(state.from);
  const link = state.direction === "fanin"
    ? { source: netNode.id, target: from.id }
    : { source: from.id, target: netNode.id };
  const relation = state.relation || "continuation";
  const key = `${link.source}|${link.target}|${relation}`;
  if (result.linkKeys.has(key)) return;
  result.linkKeys.add(key);
  result.links.push(Object.freeze({ ...link, relation, depth: state.depth }));
}

function followCellEndpoint(result, queues, state, context, endpoint, templates, limits) {
  const cell = context.template.cellByInstance.get(endpoint.localId);
  if (!cell) return;
  appendTemplateDiagnostics(result, context, cell.instance);
  if (cell.childModuleName) {
    const childPortName = endpoint.childPortName || endpoint.terminalId;
    const nextPath = [...state.occurrencePath, cell.instance];
    if (nextPath.length > limits.maximumDepth || state.moduleAncestry.includes(cell.childModuleName)) {
      addBoundary(result, state, "recursive-cycle", cell.childModuleName);
      return;
    }
    const childContext = resolveOccurrenceContext(templates, state.rootModuleName, nextPath);
    if (!childContext) {
      addBoundary(result, state, "missing-occurrence", nextPath.join("/"));
      return;
    }
    appendTemplateDiagnostics(result, childContext);
    const childPort = childContext.template.portByName.get(childPortName);
    if (!childPort) { addBoundary(result, state, "missing-child-port", `${cell.instance}.${childPortName}`); return; }
    const expectedDirection = state.direction === "fanin" ? ["output", "inout"] : ["input", "inout"];
    if (!expectedDirection.includes(childPort.direction)) {
      if (childPort.direction === "unknown") addBoundary(result, state, "unknown-boundary-direction", `${cell.instance}.${childPortName}`);
      return;
    }
    if (Object.hasOwn(endpoint, "childNet") && !endpoint.childNet) {
      addBoundary(result, state, "unresolved-child-port", `${cell.instance}.${childPortName}`);
      return;
    }
    enqueue(queues, result, childContext, endpoint.childNet || childPort.name, state.direction, state.depth, state.depthLimit, {
      from: nodeKey(context, endpoint.kind, endpoint.localId, endpoint.terminalId),
      relation: "module-boundary",
      moduleAncestry: [...state.moduleAncestry, cell.childModuleName]
    });
    return;
  }

  if (cell.type && !templates.has(cell.type) && cell.operatorInfo?.origin !== "expression") {
    if (cell.semantics?.naming?.interface === "incompatible" ||
        cell.operatorInfo?.recognized && cell.operatorInfo.interfaceStatus !== "verified") {
      addBoundary(result, state, "unverified-interface", cell.type);
    } else if (cell.blackbox || cell.semantics?.kind === "blackbox") {
      addBoundary(result, state, "blackbox", cell.type);
    }
  }
  const childDirection = state.direction === "fanin" ? ["input", "inout"] : ["output", "inout"];
  for (const pin of cell.pins.filter((item) => childDirection.includes(item.direction))) {
    enqueue(queues, result, context, pin.net, state.direction, state.depth + 1, state.depthLimit, {
      from: nodeKey(context, endpoint.kind, endpoint.localId, endpoint.terminalId),
      relation: "logic-cell",
      terminalId: pin.slot || pin.name
    });
  }
}

function followPortEndpoint(result, queues, state, context, endpoint, templates, limits) {
  if (context.occurrencePath.length === 0) {
    addBoundary(result, state, "root-port", endpoint.localId);
    return;
  }
  const parentPath = context.occurrencePath.slice(0, -1);
  const parentContext = resolveOccurrenceContext(templates, state.rootModuleName, parentPath);
  const parentInstance = parentContext?.template.cellByInstance.get(context.occurrencePath.at(-1));
  if (parentContext) appendTemplateDiagnostics(result, parentContext, parentInstance?.instance);
  const pins = parentInstance?.pins.filter((item) => item.net && (Object.hasOwn(item, "childNet")
    ? item.childNet === endpoint.localId : (item.childPortName || item.rawName || item.name) === endpoint.localId));
  if (!pins?.length) {
    const unverified = parentInstance?.pins.some(item => item.childPortName && !item.childNet);
    if (unverified) result.partial = true;
    addBoundary(result, state, unverified ? "unresolved-child-port" : "missing-parent-port", endpoint.localId);
    return;
  }
  const expectedDirection = state.direction === "fanin" ? ["input", "inout"] : ["output", "inout"];
  if (!expectedDirection.includes(endpoint.direction)) {
    if (endpoint.direction === "unknown") addBoundary(result, state, "unknown-boundary-direction", endpoint.localId);
    return;
  }
  for (const pin of pins) {
    const parentEndpoint = {
      kind: "cell",
      localId: parentInstance.instance,
      terminalId: pin.slot || pin.name,
      pin: pin.name,
      slot: pin.slot || pin.name,
      direction: pin.direction,
      childModuleName: parentInstance.childModuleName,
      childPortName: pin.childPortName,
      childNet: pin.childNet
    };
    addNode(result, parentContext, "cell", parentEndpoint.localId, parentEndpoint.terminalId, parentEndpoint);
    enqueue(queues, result, parentContext, pin.net, state.direction, state.depth, state.depthLimit, {
      from: nodeKey(context, endpoint.kind, endpoint.localId, endpoint.terminalId),
      relation: "module-boundary",
      moduleAncestry: state.moduleAncestry.slice(0, -1)
    });
  }
}

function enqueue(queues, result, context, net, direction, depth, depthLimit, link = {}) {
  if (!net) return;
  if (queues.size >= result.limits.maximumFrontier) {
    result.truncated = true;
    result.hiddenNodeCount += 1;
    if (!result.boundaryKeys.has("frontier-limit")) result.diagnostics.push(diagnostic("frontier-limit", `Frontier limit reached at ${net}`));
    result.boundaryKeys.add("frontier-limit");
    return;
  }
  queues.push({
    rootModuleName: result.rootModuleName,
    occurrencePath: [...context.occurrencePath],
    occurrenceKey: context.occurrenceKey,
    moduleName: context.moduleName,
    moduleAncestry: context.moduleAncestry,
    net,
    direction,
    depth,
    depthLimit,
    ...link
  });
}

function addNode(result, context, kind, localId, terminalId = null, extra = {}) {
  const id = nodeKey(context, kind, localId, terminalId);
  if (result.nodeById.has(id)) return result.nodeById.get(id);
  if (result.nodes.length >= result.limits.maximumVisibleNodes) {
    result.truncated = true;
    result.hiddenNodeCount += 1;
    if (!result.boundaryKeys.has("node-limit")) {
      result.boundaryKeys.add("node-limit");
      result.diagnostics.push(diagnostic("node-limit", "Visible node limit reached in " + context.moduleName));
    }
    return null;
  }
  const node = Object.freeze({
    id,
    kind,
    moduleName: context.moduleName,
    occurrencePath: Object.freeze([...context.occurrencePath]),
    localId,
    ...(kind === "cell" ? { semantics: context.template.cellByInstance.get(localId)?.semantics } : {}),
    ...(kind === "cell" && context.template.cellByInstance.get(localId)?.operatorInfo ? {
      operatorInfo: context.template.cellByInstance.get(localId).operatorInfo,
      label: context.template.cellByInstance.get(localId).displayName,
      type: context.template.cellByInstance.get(localId).type
    } : {}),
    ...(terminalId && kind !== "cell" ? { terminalId } : {}),
    ...(extra.direction ? { direction: extra.direction } : {}),
    ...(extra.pin ? { pin: extra.pin } : {}),
    ...("label" in extra ? { label: extra.label } : {}),
    ...(extra.type ? { type: extra.type } : {})
  });
  result.nodeById.set(id, node);
  result.nodes.push(node);
  return node;
}

function addLink(result, state, endpointNode, relation) {
  const netId = nodeKeyFromState(state);
  const link = relation === "driver"
    ? { source: endpointNode.id, target: netId, relation, depth: state.depth }
    : { source: netId, target: endpointNode.id, relation, depth: state.depth };
  const key = `${link.source}|${link.target}|${relation}`;
  if (result.linkKeys.has(key)) return;
  result.linkKeys.add(key);
  result.links.push(Object.freeze(link));
}

function addBoundary(result, state, reason, detail = null) {
  const key = `${state.occurrenceKey}|${state.net}|${state.direction}|${reason}|${detail || ""}`;
  if (result.boundaryKeys.has(key)) return;
  result.boundaryKeys.add(key);
  if (/^(?:missing|unknown|unresolved)-/.test(reason) || reason === "recursive-cycle") result.partial = true;
  result.diagnostics.push(diagnostic(reason, detail || `${state.moduleName}.${state.net}`));
}

function resolveOccurrenceContext(templates, rootModuleName, occurrencePath) {
  const registry = templateRegistries.get(templates);
  if (registry) {
    let entry = registry.defaults.get(rootModuleName);
    if (!entry) return null;
    const moduleAncestry = [rootModuleName], prefix = [];
    for (const segment of occurrencePath) {
      prefix.push(segment);
      const key = JSON.stringify([rootModuleName, ...prefix]);
      const cached = registry.variants.get(key);
      if (cached) { entry = cached; registry.variants.delete(key); registry.variants.set(key, cached); }
      else {
        const cells = (entry.module.cells || []).filter(cell => cell.instance === segment);
        if (cells.length !== 1) return null;
        const cell = cells[0], childName = entry.template.cellByInstance.get(segment)?.childModuleName;
        const module = registry.moduleByName.get(childName);
        if (!module) return null;
        const environment = createModuleParameterEnvironment(module, cell, entry.environment);
        const forceDetailedSignals = templateVariantDetails.get(entry.template)?.childForceDetailedSignals.get(segment);
        const template = createModuleConnectivityTemplate(module, registry.moduleByName,
          { ...registry.options, hierarchyDetailPlan: registry.detailPlan, parameterEnvironment: environment, forceDetailedSignals }, registry.sameSourceMap);
        entry = { module, environment, template };
        if (registry.variants.size >= maximumCachedOccurrenceVariants) registry.variants.delete(registry.variants.keys().next().value);
        registry.variants.set(key, entry);
      }
      moduleAncestry.push(entry.module.name);
    }
    return { template: entry.template, moduleName: entry.module.name, occurrencePath: [...occurrencePath],
      occurrenceKey: JSON.stringify([rootModuleName, ...occurrencePath]), moduleAncestry };
  }
  const rootTemplate = templates.get(rootModuleName);
  if (!rootTemplate) return null;
  let template = rootTemplate;
  const moduleAncestry = [rootModuleName];
  for (const segment of occurrencePath) {
    const cell = template.cellByInstance.get(segment);
    if (!cell?.childModuleName) return null;
    template = templates.get(cell.childModuleName);
    if (!template) return null;
    moduleAncestry.push(template.moduleName);
  }
  return {
    template,
    moduleName: template.moduleName,
    occurrencePath: [...occurrencePath],
    occurrenceKey: JSON.stringify([rootModuleName, ...occurrencePath]),
    moduleAncestry
  };
}

function appendTemplateDiagnostics(result, context, activeInstance = null) {
  for (const item of context.template.diagnostics || []) {
    if (item.instance && item.instance !== activeInstance) continue;
    const key = JSON.stringify([context.occurrenceKey, item.code, item.parameter, item.net, item.reason, item.instance, item.pin]);
    if (result.templateDiagnosticKeys.has(key) || result.templateDiagnosticKeys.size >= 200) continue;
    result.templateDiagnosticKeys.add(key);
    result.partial ||= item.partial === true;
    result.diagnostics.push({ ...item, moduleName: context.moduleName, occurrencePath: [...context.occurrencePath] });
  }
}

function createResult(root, rootModuleName, rootPath, limits) {
  return {
    root: root ? { ...root, occurrencePath: [...rootPath] } : null,
    rootModuleName,
    rootOccurrencePath: [...rootPath],
    limits,
    nodes: [],
    nodeById: new Map(),
    links: [],
    linkKeys: new Set(),
    diagnostics: [],
    boundaryKeys: new Set(),
    templateDiagnosticKeys: new Set(),
    hiddenNodeCount: 0,
    truncated: false,
    partial: false
  };
}

function finalizeResult(result) {
  return Object.freeze({
    root: result.root ? Object.freeze(result.root) : null,
    rootModuleName: result.rootModuleName,
    rootOccurrencePath: Object.freeze([...result.rootOccurrencePath]),
    nodes: Object.freeze(result.nodes.toSorted(compareNode)),
    links: Object.freeze(result.links.toSorted(compareLink)),
    diagnostics: Object.freeze(result.diagnostics.toSorted(compareDiagnostic)),
    hiddenNodeCount: result.hiddenNodeCount,
    truncated: result.truncated,
    partial: result.partial
  });
}

function finalizeMergedResult(results, roots, maximumVisibleNodes) {
  const nodes = [];
  const nodeById = new Map();
  let hiddenNodeCount = 0;
  let truncated = false;
  const links = new Map();
  const diagnostics = new Map();
  for (const result of results) {
    hiddenNodeCount += result.hiddenNodeCount || 0;
    truncated ||= result.truncated;
    for (const node of result.nodes || []) {
      if (nodeById.has(node.id)) continue;
      if (nodes.length >= maximumVisibleNodes) {
        hiddenNodeCount += 1;
        truncated = true;
        continue;
      }
      nodeById.set(node.id, node);
      nodes.push(node);
    }
    for (const link of result.links || []) {
      const key = `${link.source}|${link.target}|${link.relation || ""}`;
      if (!links.has(key) && nodeById.has(link.source) && nodeById.has(link.target)) links.set(key, link);
    }
    for (const item of result.diagnostics || []) {
      const key = `${item.code || ""}|${item.message || ""}`;
      diagnostics.set(key, item);
    }
  }
  const first = results[0] || null;
  return Object.freeze({
    root: roots.length === 1 ? first?.root || null : Object.freeze({ roots: roots.map((root) => ({ ...root })) }),
    rootModuleName: first?.rootModuleName || null,
    rootOccurrencePath: Object.freeze([...(first?.rootOccurrencePath || [])]),
    nodes: Object.freeze(nodes.toSorted(compareNode)),
    links: Object.freeze([...links.values()].toSorted(compareLink)),
    diagnostics: Object.freeze([...diagnostics.values()].toSorted(compareDiagnostic)),
    hiddenNodeCount,
    truncated,
    partial: results.some(result => result.partial)
  });
}

function normalizeLimits(options) {
  return {
    faninDepth: normalizeLimit(options.faninDepth, DEFAULT_HIERARCHY_CONE_LIMITS.faninDepth, 0),
    fanoutDepth: normalizeLimit(options.fanoutDepth, DEFAULT_HIERARCHY_CONE_LIMITS.fanoutDepth, 0),
    maximumVisibleNodes: normalizeLimit(options.maximumVisibleNodes ?? options.maxNodes, DEFAULT_HIERARCHY_CONE_LIMITS.maximumVisibleNodes, 1),
    maximumFrontier: normalizeLimit(options.maximumFrontier, DEFAULT_HIERARCHY_CONE_LIMITS.maximumFrontier, 1),
    maximumDepth: normalizeLimit(options.maximumDepth, 64, 0)
  };
}

function normalizeDirections(value) {
  if (value === "fanin" || value === "fanout") return [value];
  return ["fanin", "fanout"];
}

function normalizeOccurrencePath(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return [];
  return value.filter((segment) => typeof segment === "string" && segment.length > 0);
}

function normalizeDirection(value) {
  return value === "input" || value === "output" || value === "inout" ? value : "unknown";
}

function nodeKey(context, kind, localId, terminalId = null) {
  return [context.occurrenceKey, kind, localId, kind === "cell" ? "" : terminalId || ""].join("|");
}

function nodeKeyFromState(state) {
  return [state.occurrenceKey, "net", state.net, ""].join("|");
}

function uniqueEndpoints(endpoints) {
  const seen = new Set();
  return endpoints.filter((endpoint) => {
    const key = `${endpoint.kind}|${endpoint.localId}|${endpoint.terminalId || ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).toSorted(compareEndpoint).map((endpoint) => Object.freeze({ ...endpoint }));
}

function compareNamed(left, right) {
  return compareValues(left?.name || left?.instance, right?.name || right?.instance);
}

function compareEndpoint(left, right) {
  return compareValues(`${left.kind}:${left.localId}:${left.terminalId || ""}`, `${right.kind}:${right.localId}:${right.terminalId || ""}`);
}

function compareNode(left, right) {
  return compareValues(left.id, right.id);
}

function compareLink(left, right) {
  return compareValues(`${left.source}|${left.target}|${left.relation}`, `${right.source}|${right.target}|${right.relation}`);
}

function compareDiagnostic(left, right) {
  return compareValues(`${left.code}:${left.message}`, `${right.code}:${right.message}`);
}

function compareStates(left, right) {
  return left.depth - right.depth || compareValues(left.occurrenceKey, right.occurrenceKey)
    || compareValues(left.net, right.net) || compareValues(left.direction, right.direction)
    || compareValues(left.from || "", right.from || "") || compareValues(left.relation || "", right.relation || "");
}

function compareValues(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeLimit(value, fallback, minimum) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(minimum, Math.floor(number)) : fallback;
}

function diagnostic(code, message) {
  return Object.freeze({ code, severity: "warning", message });
}
