import { builtinCellTitle } from "../../infer/builtin_cells.js";
import { createModuleParameterEnvironment } from "../../netlist/parameter_occurrence.js";
import { lowerGraphExpressions } from "../../netlist/expression_graph.js";
import { lowerAlwaysBlocks } from "../../netlist/always_graph.js";
import { evidencedDirection, resolveGraphCellSemantics } from "../../netlist/graph_operator_profiles.js";
import { isWritableSignalSequence } from "../../netlist/connection_sequences.js";
import { resolveCellPinFormalWidth } from "../../infer/cell_semantics.js";
import { mergeProviderGraphOverrides } from "./provider_ir_adapter.js";
import { prepareHierarchyResolvers, compareNamed, compareValues } from "./hierarchy_detail_plan.js";

const templateVariantDetails = new WeakMap();

export function getHierarchyTemplatePathFacts(template) {
  return templateVariantDetails.get(template)?.pathFacts || null;
}

export function getChildDetailedSignals(template, instance) {
  return templateVariantDetails.get(template)?.childForceDetailedSignals.get(instance);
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

function effectivePortRange(port, resolver, endpointsByRoot) {
  const projected = endpointsByRoot.get(port.name);
  if (projected?.range) return { ...projected.range };
  const sequence = resolver.getPortSequence(port);
  if (sequence.kind === "reference" && !sequence.scalar && Number.isSafeInteger(sequence.width)) return { msb: sequence.left, lsb: sequence.right, width: sequence.width };
  return port.range ? { ...port.range } : null;
}

function normalizeDirection(value) {
  return value === "input" || value === "output" || value === "inout" ? value : "unknown";
}

export function uniqueEndpoints(endpoints) {
  const seen = new Set();
  return endpoints.filter((endpoint) => {
    const key = `${endpoint.kind}|${endpoint.localId}|${endpoint.terminalId || ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).toSorted(compareEndpoint).map((endpoint) => Object.freeze({ ...endpoint }));
}

function compareEndpoint(left, right) {
  return compareValues(`${left.kind}:${left.localId}:${left.terminalId || ""}`, `${right.kind}:${right.localId}:${right.terminalId || ""}`);
}
