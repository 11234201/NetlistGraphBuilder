import { LIBERTY_LIMITS } from "../contracts/liberty.js";
import { inferPinDirection } from "../infer/defaultCellRules.js";
import { resolveCellPinFormalWidth } from "../infer/cell_semantics.js";
import { builtinCellTitle } from "../infer/builtin_cells.js";
import { getNetDisplayName, getPortDisplayName } from "./model.js";
import { isInvertingOutputGate } from "../infer/defaultCellRules.js";
import { getPinConnectionEndpoints, getPinConnectionIssue } from "./pin_connections.js";
import { createModuleConnectionResolver } from "./connection_resolver.js";
import { createGraphSignalConnections } from "./graph_signal_connections.js";
import { isWritableSignalSequence } from "./connection_sequences.js";
import { createCompactSignalDisplayPlan } from "./compact_signal_display.js";
import { planMultiDriverEdges } from "./multi_driver_budget.js";
import { lowerGraphExpressions } from "./expression_graph.js";
import { lowerAlwaysBlocks } from "./always_graph.js";
import { evidencedDirection, resolveGraphCellSemantics } from "./graph_operator_profiles.js";
import {
  createModuleParameterEnvironment, resolveDeclarationRange, resolveOccurrenceParameterEnvironment
} from "./parameter_occurrence.js";

export function buildSchematicGraph(module, options = {}) {
  const overrides = normalizeGraphOverrides(options.overrides);
  const moduleList = Array.isArray(options.moduleLibrary)
    ? options.moduleLibrary
    : Array.isArray(options.design?.modules)
      ? options.design.modules
      : options.moduleLibrary instanceof Map
        ? [...options.moduleLibrary.values()]
        : [];
  const moduleByName = normalizeModuleLibrary(options.moduleLibrary || options.design?.modules);
  const sameFileModules = new Map();
  if (module.sourceFile) {
    for (const item of moduleList) {
      if (item.sourceFile !== module.sourceFile) continue;
      for (const key of [item.name, item.originalName]) {
        if (key && !sameFileModules.has(key)) sameFileModules.set(key, item);
      }
    }
  }
  const cellConfig = options.cellConfig || null;
  const operatorProfiles = options.operatorProfiles || cellConfig?.operatorProfiles;
  const graph = {
    moduleName: module.name,
    moduleDisplayName: module.displayName,
    ...(module.originalName ? { timingModuleName: module.originalName } : {}),
    ...(module.attributes?.length ? { moduleAttributes: module.attributes } : {}),
    nodes: [],
    edges: [],
    diagnostics: [...module.diagnostics],
    stats: {
      ports: module.ports.length,
      nets: module.nets.length,
      cells: module.cells.length,
      assigns: module.assigns.length + (module.unsupportedAssigns?.length || 0)
    }
  };

  const nodeById = new Map();
  const drivers = new Map();
  const loads = new Map();
  const netRanges = new Map(module.nets.filter((net) => net.range).map((net) => [net.name, net.range]));
  let parameterEnvironment = options.parameterEnvironment || resolveOccurrenceParameterEnvironment(
    module, options.moduleLibrary || options.design?.modules, options.occurrenceRootModuleName, options.occurrencePath);
  if (!parameterEnvironment && module.parameters?.length) {
    graph.diagnostics.push({ code: "parameter-occurrence-unresolved", severity: "warning", moduleName: module.name,
      partial: true, message: "Parameter overrides could not be resolved for this occurrence" });
    parameterEnvironment = {
      ...createModuleParameterEnvironment({ name: module.name }),
      diagnostics: [],
      resolveRange: () => ({ status: "unknown", range: null })
    };
  }
  const resolverOptions = { parameterEnvironment, connectionMode: options.connectionMode,
    maximumMaterializedBits: options.maximumMaterializedBits, useLogicalConstants: operatorProfiles?.logicalConstants === true };
  let resolver = createModuleConnectionResolver(module, resolverOptions);
  const alwaysLowered = lowerAlwaysBlocks(module, { resolver });
  if (alwaysLowered) {
    graph.diagnostics = [...alwaysLowered.diagnostics, ...graph.diagnostics.slice(module.diagnostics.length)];
    module = alwaysLowered.module;
    resolver = createModuleConnectionResolver(module, resolverOptions);
  }
  const referencedModuleFor = (cell) => sameFileModules.get(cell.type) || moduleByName.get(cell.type);
  const childEnvironments = new WeakMap();
  const getChildEnvironment = (cell, referencedModule) => {
    if (!childEnvironments.has(cell) && referencedModule) childEnvironments.set(cell,
      createModuleParameterEnvironment(referencedModule, cell, resolver.parameterEnvironment));
    return childEnvironments.get(cell);
  };
  const getSemantics = (cell, directionsOnly) => {
    return resolveGraphCellSemantics(cell, resolver, {
      moduleDefinition: referencedModuleFor(cell), cellConfig, cellLibrary: options.cellLibrary,
      builtinCellRecognition: options.builtinCellRecognition !== false, netRanges,
      operatorProfiles, overrides: overrides.cellPinDirections[cell.instance] || {}
    }, directionsOnly);
  };
  const lowered = lowerGraphExpressions(module, { resolver,
    resolveInput(cell, pin) {
      const semantics = getSemantics(cell, true);
      const { pinDirections, kind } = semantics;
      const direction = pinDirections[pin.pinDisplayName || pin.pin];
      const referenced = cell.expressionOperator ? null : referencedModuleFor(cell);
      const formal = referenced?.ports.find(({ name }) => name === pin.pin);
      const formalRange = formal ? resolveFormalRange(formal, getChildEnvironment(cell, referenced)) : null;
      const derivedPort = cell.expressionOperator?.ports?.find((port) => port.name === pin.pin);
      const connectionWidth = formal ? getFormalWidth(formal, formalRange)
        : derivedPort?.formalWidth ?? derivedPort?.connectionWidth ?? resolveCellPinFormalWidth(semantics, pin.pin);
      const directionEvidence = evidencedDirection(direction, kind, pin.pin);
      return { direction: directionEvidence, connectionWidth };
    } });
  // An expression which was not lowered can still read or write a port
  // without contributing a physical endpoint to the load/driver indexes.
  let completeOutputEvidence = !module.providerBinding && !options.preserveLegacyProjection &&
    (!module.unsupportedAssigns?.length ||
      lowered?.module.assigns.length === module.assigns.length + module.unsupportedAssigns.length);
  if (lowered) {
    graph.diagnostics = [...lowered.diagnostics, ...graph.diagnostics.slice(module.diagnostics.length)];
    module = lowered.module;
    resolver = createModuleConnectionResolver(module, resolverOptions);
  }
  const netKindByName = new Map(module.nets.map((net) => [net.name, net.declaredKind]));
  const signalFacts = createGraphSignalConnections(module, resolver);
  const endpointByName = new Map();
  const rememberEndpoint = (endpoint) => {
    if (endpoint?.unresolved) completeOutputEvidence = false;
    if (!endpoint?.name) return;
    const previous = endpointByName.get(endpoint.name);
    if (!previous || previous.unresolved && !endpoint.unresolved) endpointByName.set(endpoint.name, endpoint);
  };
  const expandedPortsByName = new Map(module.ports.map((port) => [
    port.name,
    resolver.getPortEndpoints(port)
  ]));
  const pinEndpoints = new Map();
  for (const cell of module.cells) {
    for (const pin of cell.pins) {
      const endpoints = getPinConnectionEndpoints(pin, resolver);
      pinEndpoints.set(pin, endpoints);
      endpoints.forEach(rememberEndpoint);
    }
  }
  const assignIds = assignmentIdentities(module.assigns);
  const assignLanes = module.assigns.flatMap((assign, assignIndex) => {
    const connections = resolver.getAssignEndpoints(assign);
    const sourceId = assignIds[assignIndex];
    return connections.length
      ? connections.map((connection, index) => ({
        assign, connection, sourceId, identity: connections.length === 1 ? sourceId : `${sourceId}:lane:${index}`
      }))
      : [{ assign, connection: null, sourceId, identity: sourceId }];
  });
  for (const { connection } of assignLanes) {
    rememberEndpoint(connection?.lhs);
    rememberEndpoint(connection?.rhs);
  }
  for (const ports of expandedPortsByName.values()) ports.forEach(rememberEndpoint);
  graph.diagnostics.push(...resolver.diagnostics);
  const detailBudget = resolver.detailBudget;
  if (detailBudget) graph.connectionDetailBudget = detailBudget;
  if (!module.ports.some(port => port.direction === "output" && expandedPortsByName.get(port.name).length > 1) ||
      graph.diagnostics.some(item => item.partial || item.severity === "error")) completeOutputEvidence = false;
  const excludedPinNets = new Set();
  const nodeIdentityGroups = buildNodeIdentityGroups(module, expandedPortsByName, [...endpointByName.keys()], assignLanes);
  const makeNodeId = (prefix, value) => makeCollisionAwareId(prefix, value, nodeIdentityGroups);

  const addNode = (node) => {
    if (!nodeById.has(node.id)) {
      nodeById.set(node.id, node);
      graph.nodes.push(node);
    }
    return nodeById.get(node.id);
  };

  const compactRequests = new Map();
  const multiDriverNets = [];
  const addLoad = (net, load) => {
    const list = loads.get(net);
    if (list) return list.push(load);
    const netLoads = [load];
    loads.set(net, netLoads);
    const endpoint = endpointByName.get(net);
    if (endpoint?.compactRange || endpoint?.materializationLimited) {
      compactRequests.set(net, { net, loads: netLoads, endpoint });
    }
  };
  const addDriver = (net, driver) => {
    const list = drivers.get(net);
    if (!list) return drivers.set(net, [driver]);
    list.push(driver);
    if (list.length === 2) multiDriverNets.push(net);
  };

  for (const [order, declaredPort] of module.ports.entries()) {
    for (const port of expandedPortsByName.get(declaredPort.name) || []) {
      if (port.direction === "input" || port.direction === "inout") {
        const node = addNode({
          id: makeNodeId("input", port.name),
          kind: "input",
          label: port.displayName,
          title: "INPUT",
          order,
          ref: port
        });
        applyNodePropertyOverrides(node, overrides);
        signalFacts?.addPort(declaredPort, port, node);
        if (!port.unresolved) addDriver(port.name, {
          nodeId: node.id,
          pin: port.displayName,
          source: "port"
        });
      }

      if (port.direction === "output" || port.direction === "inout") {
        const node = addNode({
          id: makeNodeId("output", port.name),
          kind: "output",
          label: port.displayName,
          title: "OUTPUT",
          order,
          ref: port
        });
        applyNodePropertyOverrides(node, overrides);
        signalFacts?.addPort(declaredPort, port, node);
        if (!port.unresolved) addLoad(port.name, {
          nodeId: node.id,
          pin: port.displayName,
          source: "port"
        });
      }
    }
  }

  for (const cell of module.cells) {
    const referencedModule = cell.expressionOperator ? null : referencedModuleFor(cell);
    const parameterizedChild = referencedModule?.parameters?.length || cell.parameterOverrides;
    const childEnvironment = referencedModule && parameterizedChild
      ? getChildEnvironment(cell, referencedModule) : null;
    const formalPorts = referencedModule ? new Map(referencedModule.ports.map((port) => [port.name, port])) : null;
    const semantics = getSemantics(cell);
    const { kind: cellKind, pinDirections, libraryCell, builtinCell, builtinRejection, diagnostics } = semantics;
    const { operatorInfo, dependencyModel } = semantics;
    const availableDiagnostics = Math.max(0, LIBERTY_LIMITS.maxDiagnostics - graph.diagnostics.length);
    graph.diagnostics.push(...diagnostics.slice(0, availableDiagnostics));
    if (cell.expressionOperator?.diagnostics?.length) {
      graph.diagnostics.push(...cell.expressionOperator.diagnostics.slice(0, Math.max(0, availableDiagnostics - diagnostics.length)));
    }
    const operatorPorts = new Map((operatorInfo?.ports || []).map((port) => [port.name, port]));
    const invalidOutputs = new Set();
    for (const pin of cell.pins) {
      const direction = pinDirections[pin.pinDisplayName || pin.pin]?.direction;
      if (direction !== "output" && direction !== "inout") continue;
      const sequence = resolver.getPinSequence(pin);
      if (pin.connection?.kind === "unsupported" || (sequence.width > 0 && !sequence.reason && !isWritableSignalSequence(sequence))) {
        completeOutputEvidence = false;
        invalidOutputs.add(pin);
        if (pin.connection?.kind !== "unsupported" && graph.diagnostics.length < LIBERTY_LIMITS.maxDiagnostics) graph.diagnostics.push({
          code: "invalid-output-connection", severity: "warning", instance: cell.instance, pin: pin.pin,
          span: sequence.span || cell.span, partial: true, message: "Output connection requires a writable signal"
        });
      }
    }
    const node = addNode({
      id: makeNodeId("cell", cell.instance),
      kind: "cell",
      gateKind: cellKind.kind,
      dependencyModel,
      inferenceSource: cellKind.source,
      ...(operatorInfo ? { operatorInfo, cellClass: operatorInfo.cellClass } : {}),
      ...(cellKind.naming ? { namingInference: cellKind.naming } : {}),
      ...(builtinCell && cellKind.source === "builtin" ? { builtinInfo: { name: cell.type, ...builtinCell } } : {}),
      ...(builtinRejection ? { builtinRejection } : {}),
      ...(libraryCell ? { libraryInfo: { name: libraryCell.libraryName, sourceName: libraryCell.sourceName,
        logicStatus: options.builtinCellRecognition === false && libraryCell.logic.legacyStatus || libraryCell.logic.status,
        functions: Object.fromEntries(Object.values(libraryCell.pins)
          .filter((pin) => pin.function !== null).map((pin) => [pin.name, pin.function])) } } : {}),
      label: cell.instanceDisplayName || cell.instance,
      title: (builtinCell && cellKind.source === "builtin" && builtinCellTitle(builtinCell)) || getCellTitle(cell, cellKind),
      subtitle: cell.typeDisplayName || cell.type,
      pinDirections,
      ...(cell.pins.some((pin) => {
        const endpoints = pinEndpoints.get(pin);
        return endpoints.length > 1 || endpoints.some((endpoint) =>
          endpoint.unresolved || endpoint.name !== pin.net || endpoint.pin !== (pin.pinDisplayName || pin.pin));
      }) ? { pinEndpoints: cell.pins.flatMap((pin) => pinEndpoints.get(pin)) } : {}),
      portDescriptors: cell.pins.flatMap((pin) => {
        const pinName = pin.pinDisplayName || pin.pin;
        const rule = pinDirections[pinName] || pinDirections[pin.pin] || inferPinDirection(pin.pin, cell.type);
        const endpoints = pinEndpoints.get(pin);
        const formalPort = formalPorts?.get(pin.pin);
        const formalRange = formalPort ? resolveFormalRange(formalPort, childEnvironment) : null;
        const formalWidth = formalPort ? getFormalWidth(formalPort, formalRange)
          : pin.expressionConnection ? resolveCellPinFormalWidth(semantics, pin.pin) : undefined;
        const operatorPort = operatorPorts.get(pin.pin);
        const actual = formalPort || pin.expressionConnection ? resolver.getPinSequence(pin) : null;
        const actualWidth = pin.expressionConnection?.evaluationWidth ?? (actual ? (actual.reason ? null : actual.width || null) : operatorPort?.actualWidth);
        const connectionConversion = formalWidth != null && actualWidth != null && actualWidth !== formalWidth
          ? describePortConversion(rule.direction, actualWidth, formalWidth, pin.expressionConnection?.evaluationSigned ?? actual.signed, formalPort?.signed === true) : null;
        return (endpoints.length ? endpoints : [{ pin: pinName }]).map((endpoint) => ({
          pin: endpoint.pin,
          rawPin: pin.pin,
          ...(invalidOutputs.has(pin) ? { connectionIssue: "invalid-output-connection" }
            : options.builtinCellRecognition !== false && (endpoint.connectionIssue || !endpoints.length)
              ? { connectionIssue: getPinConnectionIssue(pin, endpoints) } : {}),
          direction: rule.direction,
          role: operatorPort?.role || rule.role,
          ...(operatorPort?.role === "select" && !endpoint.unresolved && endpoint.width > 1 ? { busWidth: endpoint.width } : {}),
          ...(actualWidth !== undefined ? { actualWidth, formalWidth: formalWidth ?? operatorPort?.formalWidth ?? null } : {}),
          ...(formalRange?.width > 1 ? { formalRange } : {}),
          ...(connectionConversion ? { connectionConversion } : {}),
          side: rule.side || (rule.direction === "output" ? "right" : "left")
        }));
      }),
      outputBubble: isInvertingOutputGate(cellKind.kind),
      referencedModuleName: referencedModule?.name || null,
      referencedModuleDisplayName: referencedModule?.displayName || referencedModule?.name || null,
      ...(referencedModule?.attributes?.length ? { referencedModuleAttributes: referencedModule.attributes } : {}),
      navigationTarget: referencedModule && cell.blackbox !== true ? { kind: "unit", id: referencedModule.name } : null,
      ref: cell
    });
    if (childEnvironment) {
      const available = Math.max(0, LIBERTY_LIMITS.maxDiagnostics - graph.diagnostics.length);
      graph.diagnostics.push(...childEnvironment.diagnostics.slice(0, available).map((entry) => ({ ...entry, instance: cell.instance })));
    }
    applyNodePropertyOverrides(node, overrides);

    for (const pin of cell.pins) {
      if (invalidOutputs.has(pin)) continue;
      const rule = pinDirections[pin.pinDisplayName || pin.pin] || inferPinDirection(pin.pin, cell.type);
      // Fallback guarantees only create drawable edges. The interval query
      // deliberately cannot certify these pins as drivers or as missing.
      const skipped = ["power", "internal"].includes(rule.role);
      if (skipped || rule.source === "fallback-guarantee") {
        if (completeOutputEvidence) for (const endpoint of pinEndpoints.get(pin)) excludedPinNets.add(endpoint.name);
        if (skipped) continue;
      } else signalFacts?.addPin(node, pin, pinEndpoints.get(pin), rule.direction);
      // Share the formal pin across its physical slots. A slot such as Y{0}
      // alone cannot identify the declaration of a concatenated connection.
      const inputPort = rule.source === "module-definition" && rule.direction === "input"
        ? formalPorts?.get(pin.pin) : null;
      const moduleInput = inputPort ? { cell, pin, inputPort, referencedModule } : null;
      for (const reference of pinEndpoints.get(pin)) {
        if (reference.unresolved) continue;
        const net = reference.name;
        if (rule.direction === "output" || rule.direction === "inout") {
          addDriver(net, {
            nodeId: node.id,
            pin: reference.pin,
            source: "cell"
          });
        }
        if (rule.direction !== "output") {
          const load = { nodeId: node.id, pin: reference.pin, source: "cell" };
          if (moduleInput) {
            load.moduleInput = moduleInput;
            load.span = reference.span;
          }
          addLoad(net, load);
        }
      }
    }
  }

  for (const { assign, connection, sourceId, identity } of assignLanes) {
    const { lhs, rhs } = connection || {};
    const node = addNode({
      id: makeNodeId("assign", identity),
      kind: "assign",
      gateKind: "alias",
      inferenceSource: "assign",
      label: lhs?.displayName || assign.lhsDisplayName || assign.lhs,
      title: "ALIAS",
      subtitle: "assign alias",
      sourceAssignId: sourceId,
      assignConnections: connection ? [{ ...connection, inputPin: "I", outputPin: "Z" }] : [],
      ref: assign
    });
    applyNodePropertyOverrides(node, overrides);

    if (!lhs || !rhs || connection.unresolved || lhs.unresolved || rhs.unresolved) {
      completeOutputEvidence = false;
      continue;
    }
    addLoad(rhs.name, { nodeId: node.id, pin: "I", source: "assign" });
    addDriver(lhs.name, { nodeId: node.id, pin: "Z", source: "assign" });
  }
  if (signalFacts) {
    module.assigns.forEach((assign, index) => signalFacts.addAssign(assign, assignIds[index]));
    graph.signalConnections = signalFacts.finish();
    graph.diagnostics.push(...graph.signalConnections.diagnostics);
    for (const conflict of graph.signalConnections.conflicts) graph.diagnostics.push({
      code: "net-interval-multiple-drivers", severity: "warning", net: conflict.signalId,
      rangeLeft: conflict.left, rangeRight: conflict.right, driverCount: conflict.driverCount,
      message: `Net ${conflict.signalId}[${conflict.right}:${conflict.left}] has multiple drivers`
    });
  }

  const compactNodeUpdates = new Map();
  const updateCompactTerminal = (nodeId, pin, value) => {
    if (!compactNodeUpdates.has(nodeId)) compactNodeUpdates.set(nodeId, { widths: new Map(), issues: new Map() });
    const update = compactNodeUpdates.get(nodeId);
    if (value.width !== undefined) update.widths.set(pin, value.width);
    if (value.issue) update.issues.set(pin, value.issue);
  };
  let compactPlans;
  if (compactRequests.size) {
    // Collection can discard the entire ID table. Resolve identities for the
    // independent physical index without reconstructing the lost intervals.
    const facts = graph.signalConnections;
    const compactDisplay = createCompactSignalDisplayPlan(drivers, endpointByName, facts?.signalIds, {
      nodesById: nodeById, ...(facts?.recordBudget?.stage === "collection" && { getSignalId: resolver.getSignalId })
    });
    for (const request of compactRequests.values()) request.exactDriver = drivers.has(request.net);
    compactPlans = compactDisplay.connectAll(compactRequests.values());
    for (const { request, planned } of compactPlans) request.handled = planned.handled;
    const compactStats = compactDisplay.stats();
    if (compactStats.limits) graph.compactDisplayBudget = compactStats;
  }
  const multiDriverPlans = multiDriverNets.length
    ? planMultiDriverEdges(module.name, multiDriverNets, drivers, loads, compactRequests) : null;
  for (const [net, netLoads] of loads) {
    if (!compactRequests.size || !compactRequests.has(net)) emitNamedNet(net, netLoads);
  }
  if (compactPlans) {
    for (const { request: { net, loads: netLoads }, planned } of compactPlans) {
      if (planned.handled) {
        for (const node of planned.nodes) addNode(node);
        graph.edges.push(...planned.edges);
        graph.diagnostics.push(...planned.diagnostics);
        for (const terminal of planned.terminalWidths) updateCompactTerminal(terminal.nodeId, terminal.pin, { width: terminal.width });
        if (planned.partial) for (const load of netLoads) {
          updateCompactTerminal(load.nodeId, load.pin, { issue: planned.diagnostics[0]?.code || "compact-display-source-partial" });
        }
      } else emitNamedNet(net, netLoads);
    }
  }
  function emitNamedNet(net, netLoads) {
    const endpoint = endpointByName.get(net);
    const signalSpan = endpoint?.rootName && (endpoint.bitIndex !== undefined || endpoint.width > 1)
      ? { signalId: resolver.getSignalId(endpoint.rootName), rootName: endpoint.rootName,
        ...(endpoint.rootDisplayName && endpoint.rootDisplayName !== endpoint.rootName ? { rootDisplayName: endpoint.rootDisplayName } : {}),
        left: endpoint.bitIndex ?? endpoint.left, right: endpoint.bitIndex ?? endpoint.right, width: endpoint.width }
      : null;
    const displayName = endpoint?.displayName || getNetDisplayName(module, net);
    const netDrivers = drivers.get(net) || [createImplicitDriver(
      module, graph, addNode, net, overrides, makeNodeId, netKindByName, endpoint, netLoads
    )];
    let majority, otherLoads;
    if (netDrivers.length > 1) {
      const plan = multiDriverPlans.get(net);
      graph.diagnostics.push({
        severity: "warning",
        code: "net-multiple-drivers",
        message: `Net ${displayName} has multiple drivers`,
        ...plan.demand,
        signal: endpoint?.rootName,
        bitIndex: endpoint?.bitIndex,
        span: endpoint?.span
      });
      // Even a tiny output can hide a quadratic number of identical
      // self-pairs. For every non-majority pin, at least half the drivers
      // connect, so the remaining work is bounded by the actual edge count.
      majority = plan.majority;
      if (majority) otherLoads = netLoads.filter(load => load.nodeId !== majority.nodeId || load.pin !== majority.pin);
    }
    for (const driver of netDrivers) {
      const targets = majority && driver.nodeId === majority.nodeId && driver.pin === majority.pin ? otherLoads : netLoads;
      for (const load of targets) {
        if (driver.nodeId === load.nodeId && driver.pin === load.pin) continue;
        graph.edges.push({
          id: makeId("edge", `${driver.nodeId}:${load.nodeId}:${net}:${graph.edges.length}`),
          source: driver.nodeId,
          target: load.nodeId,
          net,
          label: displayName,
          ...(signalSpan ? { signalSpan } : {}),
          sourcePin: driver.pin,
          targetPin: load.pin
        });
      }
    }
  }

  for (const [nodeId, update] of compactNodeUpdates) {
    const node = nodeById.get(nodeId);
    if (!node) continue;
    if (node.kind === "assign" && !node.portDescriptors) node.portDescriptors = [
      { pin: "I", direction: "input", side: "left", busWidth: node.assignConnections[0]?.rhs?.width || 1 },
      { pin: "Z", direction: "output", side: "right", busWidth: node.assignConnections[0]?.lhs?.width || 1 }
    ];
    if ((node.kind === "input" || node.kind === "output") && update.widths.size) node.busWidth = Math.max(...update.widths.values());
    if (node.portDescriptors) node.portDescriptors = node.portDescriptors.map(port => update.widths.has(port.pin) || update.issues.has(port.pin)
      ? { ...port, ...(update.widths.has(port.pin) ? { busWidth: update.widths.get(port.pin) } : {}),
        ...(update.issues.has(port.pin) ? { connectionIssue: "vector-width-limit" } : {}) } : port);
    if (!update.issues.size) continue;
    node.compactDisplayIssue = update.issues.values().next().value;
    if (node.kind === "assign") node.assignConnections = node.assignConnections.map(connection => ({ ...connection, unresolved: true }));
    if (node.kind === "cell") {
      const references = node.pinEndpoints || node.ref.pins.flatMap(pin => pinEndpoints.get(pin) || []);
      node.pinEndpoints = references.map(pin => update.issues.has(pin.pin) ? { ...pin, unresolved: true, connectionIssue: "vector-width-limit" } : pin);
    }
  }
  annotateGraphMetadata(graph, pinEndpoints);
  // Use the same qualified root keys as the connection resolver. A full
  // port declaration outlives projection into individual bit terminals.
  collectDeclarationAttributes(graph, module, resolver);
  if (completeOutputEvidence && graph.signalConnections && !graph.signalConnections.diagnostics.length) {
    // Unknown pin evidence also invalidates a downstream alias. The set
    // doubles as a queue, visiting each reachable net once even in a cycle.
    for (const net of excludedPinNets) for (const load of loads.get(net) || []) {
      if (load.source === "assign") excludedPinNets.add(nodeById.get(load.nodeId).assignConnections[0].lhs.name);
    }
    const facts = partialOutputLoads(expandedPortsByName, resolver, loads, drivers, excludedPinNets, makeNodeId, overrides);
    if (facts.length) graph.partialOutputLoads = facts;
  }

  return graph;
}

// Keep raw contact evidence before alias folding. A folded edge can look
// isolated even when a real assignment reads the same bit. Only consider
// already materialized ports, never enumerate a compact declaration.
function partialOutputLoads(expanded, resolver, loads, drivers, excludedPinNets, makeNodeId, overrides) {
  const facts = [];
  for (const [name, ports] of expanded) {
    const first = ports[0], range = first?.range;
    if (first?.direction !== "output" || ports.length < 2 || ports.length !== range?.width ||
        resolver.hasTruncatedAssignRead(name) ||
        !ports.some(port => drivers.has(port.name)) || ports.every(port => drivers.has(port.name))) continue;
    const step = range.msb < range.lsb ? 1 : -1;
    if (!ports.every((port, index) => port.bitIndex === range.msb + step * index &&
        port.parentName === name && port.width === 1 && !port.materializationLimited && !excludedPinNets.has(port.name))) continue;
    const members = ports.map(({ name: net, bitIndex }) => {
      const nodeId = makeNodeId("output", net), contacts = loads.get(net);
      if (contacts?.length === 1 && contacts[0].nodeId === nodeId && !drivers.has(net)) {
        const sourceId = makeNodeId("implicit", net);
        if (!overrides.nodeProperties[nodeId] && !overrides.nodeProperties[sourceId]) return { nodeId, bitIndex, sourceId };
      }
      return { nodeId, bitIndex };
    });
    if (members.some(member => member.sourceId)) facts.push({ signalId: resolver.getSignalId(name), members });
  }
  return facts;
}

function describePortConversion(direction, actualWidth, formalWidth, actualSigned, formalSigned) {
  if (direction !== "input" && direction !== "output") return { kind: "unresolved", direction, actualWidth, formalWidth };
  const [fromWidth, toWidth, signed] = direction === "input"
    ? [actualWidth, formalWidth, actualSigned] : [formalWidth, actualWidth, formalSigned];
  const kind = fromWidth > toWidth ? "truncate" : signed === true ? "sign-extend" : "zero-extend";
  return { kind, direction, fromWidth, toWidth };
}

function resolveFormalRange(declaration, environment) {
  return environment ? resolveDeclarationRange(declaration, environment) : declaration.range;
}

function getFormalWidth(declaration, range) {
  return range?.width ?? (declaration.rangeExpression ? null : 1);
}

function annotateGraphMetadata(graph, pinEndpoints) {
  const fanoutByNodeId = new Map();
  for (const edge of graph.edges) {
    fanoutByNodeId.set(edge.source, (fanoutByNodeId.get(edge.source) || 0) + 1);
  }
  for (const node of graph.nodes) {
    if (node.kind !== "cell") {
      continue;
    }
    const outputNets = uniqueValues(node.ref.pins.flatMap((pin) => {
      const direction = node.pinDirections?.[pin.pinDisplayName || pin.pin]?.direction;
      return direction === "output" || direction === "inout"
        ? pinEndpoints.get(pin).map((endpoint) => endpoint.displayName || endpoint.name) : [];
    }));
    const fanout = fanoutByNodeId.get(node.id) || 0;
    node.metadata = {
      cellType: node.subtitle || "-",
      instance: node.label,
      outputNets,
      fanout
    };
    node.metadataText = `${node.metadata.cellType} | ${outputNets.join(", ") || "-"} | fo ${fanout}`;
  }
}

function normalizeModuleLibrary(value) {
  if (value instanceof Map) return value;
  const modules = Array.isArray(value) ? value : value?.modules || [];
  return new Map(modules.map((item) => [item.name, item]));
}

function collectDeclarationAttributes(graph, module, resolver) {
  const nets = [], declarations = [], ports = [];
  for (const net of module.nets || []) {
    if (!Array.isArray(net.attributes) || !net.attributes.length) continue;
    const id = resolver.getSignalId(net.name), range = resolver.getDeclarationRange(net.name);
    nets.push([id, net.attributes]);
    declarations.push([id, { name: net.displayName || net.name,
      ...(range && { left: range.msb, right: range.lsb }) }]);
  }
  if (nets.length) {
    graph.netAttributes = Object.fromEntries(nets);
    graph.attributeDeclarations = Object.fromEntries(declarations);
  }
  for (const port of module.ports || []) {
    if (Array.isArray(port.attributes) && port.attributes.length) ports.push([port.name, port.attributes]);
  }
  if (ports.length) graph.portAttributes = Object.fromEntries(ports);
}

function getCellTitle(cell, cellKind) {
  if (cellKind.kind === "module") {
    return "MODULE";
  }
  if (cellKind.kind === "operator" && cellKind.naming?.operatorFamily) return cellKind.naming.operatorFamily;
  if (cellKind.kind !== "blackbox") {
    return cellKind.kind.toUpperCase();
  }
  if (cellKind.naming?.core) return cellKind.naming.core;

  const type = String(cell.typeDisplayName || cell.type || "BLACKBOX").replace(/^\\/, "");
  const driveStrengthIndex = type.search(/X\d/i);
  const functionalPrefix = driveStrengthIndex > 0
    ? type.slice(0, driveStrengthIndex)
    : type.match(/^[A-Za-z]+\d*/)?.[0] || type;
  return functionalPrefix.slice(0, 18).toUpperCase();
}

function applyNodePropertyOverrides(node, overrides) {
  const propertyOverride = overrides.nodeProperties[node.id];
  if (!propertyOverride) {
    return;
  }

  for (const key of ["label", "title", "subtitle", "gateKind", "inferenceSource"]) {
    if (propertyOverride[key] !== undefined && propertyOverride[key] !== "") {
      if (key === "gateKind") node.semanticGateKind = node.gateKind;
      if (key === "inferenceSource") node.semanticInferenceSource = node.inferenceSource;
      node[key] = String(propertyOverride[key]);
      if (key === "label") node.hasExplicitLabel = true;
      if (key === "title") node.hasExplicitTitle = true;
      if (key === "gateKind") node.hasExplicitGateKind = true;
    }
  }
}

function normalizeGraphOverrides(overrides) {
  return {
    nodeProperties: overrides?.nodeProperties || {},
    cellPinDirections: overrides?.cellPinDirections || {}
  };
}

// A primary output and a child input are both loads. Report one stable
// example only when the exact net has no driver, without inferring direction.
function connectedModuleInput(loads) {
  if (!loads.some(load => load.source === "port")) return null;
  let first = null;
  for (const load of loads) {
    if (!load.moduleInput) continue;
    const { cell, pin } = load.moduleInput;
    const previous = first?.moduleInput;
    if (!previous || cell.instance < previous.cell.instance ||
        (cell.instance === previous.cell.instance && pin.pin < previous.pin.pin)) first = load;
  }
  if (!first) return null;
  const { cell, pin, inputPort, referencedModule } = first.moduleInput;
  const portSpan = inputPort.directionSpan || inputPort.span;
  return {
    span: first.span,
    description: `${cell.instanceDisplayName || cell.instance}.${pin.pinDisplayName || pin.pin} is declared as an input in ${referencedModule.displayName || referencedModule.name}`,
    moduleInput: { instance: cell.instance, pin: pin.pin, moduleName: referencedModule.name, direction: inputPort.direction,
      ...(referencedModule.sourceFile && { fileName: referencedModule.sourceFile }), ...(portSpan && { portSpan }) }
  };
}

function createImplicitDriver(module, graph, addNode, net, overrides, makeNodeId, netKindByName, endpoint, loads) {
  const constant = endpoint?.literal ?? isConstantNet(net, netKindByName);
  const displayName = endpoint?.displayName || getNetDisplayName(module, net);
  const kind = constant ? "constant" : "implicit";
  const node = addNode({
    id: makeNodeId(kind, net),
    kind,
    label: displayName,
    title: constant ? "CONST" : "IMPLICIT",
    order: -1,
    ref: { name: net, displayName, ...(endpoint?.rootName ? { rootName: endpoint.rootName } : {}),
      ...(constant && endpoint?.literalSequence ? { literalSequence: endpoint.literalSequence } : {}) }
  });
  applyNodePropertyOverrides(node, overrides);

  if (!constant) {
    const input = connectedModuleInput(loads);
    graph.diagnostics.push({
      severity: "warning",
      code: "net-unresolved-driver",
      message: `Net ${displayName} has no explicit driver${input ? ". " + input.description : ""}`,
      ...(input && { moduleInput: input.moduleInput }),
      net,
      signal: endpoint?.rootName,
      bitIndex: endpoint?.bitIndex,
      span: input?.span || endpoint?.span
    });
  }

  return {
    nodeId: node.id,
    pin: getPortDisplayName(module, net),
    source: kind
  };
}

function isConstantNet(net, netKindByName) {
  if (netKindByName?.has(net)) {
    return netKindByName.get(net) === "literal";
  }
  return /^(?:\d+)?'[sS]?[bBdDhHoO][0-9a-fA-FxXzZ?_]+$/.test(net) ||
    /^'[01xXzZ]$/.test(net) || /^-?\d+$/.test(net);
}

function uniqueValues(values) {
  return [...new Set(values.filter(Boolean))];
}

export function makeId(prefix, value) {
  const safe = String(value).replace(/[^A-Za-z0-9_:.~-]+/g, "_");
  return `${prefix}:${safe}`;
}

// Preserve existing IDs except for duplicate spellings and escaped names
// that can impersonate the structured namespace or a generated lane suffix.
function assignmentIdentities(assigns) {
  const keys = assigns.map(assign => `${assign.lhs}:${assign.rhs}`);
  const seen = new Set(), ambiguous = new Set(), occurrences = new Map();
  for (const key of keys) {
    if (seen.has(key) || key.startsWith(":") || /:lane:\d+$/.test(key)) ambiguous.add(key);
    seen.add(key);
  }
  if (!ambiguous.size) return keys;
  return keys.map((key, index) => {
    if (!ambiguous.has(key)) return key;
    const assign = assigns[index];
    const parts = [assign.lhs, assign.rhs, assign.lhsDisplayName, assign.rhsDisplayName];
    const pair = JSON.stringify(parts), occurrence = occurrences.get(pair) || 0;
    occurrences.set(pair, occurrence + 1);
    return ":" + JSON.stringify([...parts, occurrence]);
  });
}

function buildNodeIdentityGroups(module, expandedPortsByName, referencedNets, assignLanes) {
  const valuesByPrefix = new Map([
    ["input", module.ports.flatMap((port) => (expandedPortsByName.get(port.name) || [])
      .filter((item) => item.direction === "input" || item.direction === "inout").map((item) => item.name))],
    ["output", module.ports.flatMap((port) => (expandedPortsByName.get(port.name) || [])
      .filter((item) => item.direction === "output" || item.direction === "inout").map((item) => item.name))],
    ["cell", module.cells.map((cell) => cell.instance)],
    ["assign", assignLanes.map(({ identity }) => identity)],
    ["implicit", [...module.nets.map((net) => net.name), ...referencedNets]],
    ["constant", [...referencedNets]]
  ]);
  const result = new Map();
  for (const [prefix, values] of valuesByPrefix) {
    const byLegacyId = new Map();
    for (const value of values) {
      const id = makeId(prefix, value);
      if (!byLegacyId.has(id)) byLegacyId.set(id, new Set());
      byLegacyId.get(id).add(String(value));
    }
    result.set(prefix, byLegacyId);
  }
  return result;
}

function makeCollisionAwareId(prefix, value, groups) {
  const legacyId = makeId(prefix, value);
  const identities = groups.get(prefix)?.get(legacyId);
  if (!identities || identities.size < 2) return legacyId;
  const raw = String(value), legacyValue = legacyId.slice(prefix.length + 1);
  return raw === legacyValue ? legacyId : `${legacyId}~${encodeURIComponent(raw)}`;
}
