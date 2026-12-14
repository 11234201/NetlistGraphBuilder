import { analyzeGraphCone } from "./graphCone.js";
import { createGraphAliasIndex, expandGraphAliases } from "./aliasNormalizer.js";
import { getPinConnectionEndpoints } from "../netlist/pin_connections.js";
import { createModuleConnectionResolver } from "../netlist/connection_resolver.js";
import { getSignalConnectionQuery } from "../netlist/signal_connection_query.js";
import { inspectOperatorDetails, inspectOperatorOverview } from "./operator_inspection.js";
import { formatConnectionRange, summarizeSignalConnections } from "./signal_connection_summaries.js";
import { inspectPinSignals, inspectSelectedRange, inspectWireSignal, portSignal } from "./signal_inspection.js";

export function inspectGraphNode(graph, node, options = {}) {
  if (!node) {
    return null;
  }
  const hierarchyContext = createHierarchyInspectionContext(options.hierarchyContext);
  const nodeById = new Map((graph?.nodes || []).map(item => [item.id, item]));
  const endpoints = node.kind === "cell" ? indexPinEndpoints(node) : null;
  const connections = getNodeConnections(graph, node, nodeById, endpoints);
  const signal = node.signalFragment || node.signalJoin ? { name: node.label, width: node.busWidth }
    : ["input", "output"].includes(node.kind) && node.ref?.bitIndex === undefined
      ? portSignal(node.ref?.displayName || node.label, node.ref?.range) : null;
  let pinSignals;
  if (node.kind === "cell") {
    try {
      pinSignals = inspectPinSignals(graph, node, endpoints);
    } catch (error) {
      if (!options.onPinSignalsFailure) throw error;
      options.onPinSignalsFailure(error);
    }
  }
  const attributes = Array.isArray(node.ref?.attributes) ? node.ref.attributes : [];
  const referencedModuleName = node.referencedModuleName || null;
  const moduleAttributes = referencedModuleName
    ? (node.referencedModuleAttributes || hierarchyContext?.moduleByName?.get(referencedModuleName)?.attributes || [])
    : [];
  const compactLibraryRows = node.libraryInfo
    ? [["Library", `${node.libraryInfo.name} (${node.libraryInfo.sourceName})`]]
    : [];
  const formalConnections = new Map((node.portDescriptors || []).filter(({ connectionConversion }) => connectionConversion)
    .map(({ rawPin, connectionConversion }) => [rawPin, connectionConversion]));
  const connectionRows = [...formalConnections].map(([pin, conversion]) => [`${pin} connection`, conversion.kind === "unresolved"
    ? `${conversion.direction} width conversion unresolved` : `${conversion.direction} · ${conversion.kind} · ${conversion.fromWidth} → ${conversion.toWidth} bits`]);
  const definitionRows = [
    ...(node.inferenceSource ? [["Inference", node.inferenceSource]] : []),
    ...(node.builtinInfo ? [
      ["Cell category", node.builtinInfo.category],
      ["Logic status", node.builtinInfo.status],
      ["Built-in families", node.builtinInfo.sourceFamilies.join(", ")],
      ...Object.entries(node.builtinInfo.outputs).map(([pin, inputs]) =>
        [`Inputs for ${pin}`, inputs.length ? inputs.join(", ") : "constant"])
    ] : []),
    ...(node.libraryInfo ? [
      ["Library", node.libraryInfo.name],
      ["Library file", node.libraryInfo.sourceName],
      ["Library logic", node.libraryInfo.logicStatus],
      ...Object.entries(node.libraryInfo.functions || {}).map(([pin, expression]) => [`Function ${pin}`, expression])
    ] : []),
    ...inspectOperatorDetails(node.operatorInfo),
    ...connectionRows
  ];
  const definitionPresentation = {
    overview: [...inspectOperatorOverview(node.operatorInfo),
      ...(node.builtinInfo?.status ? [["Logic status", node.builtinInfo.status]] : []),
      ...(node.libraryInfo?.logicStatus ? [["Library logic", node.libraryInfo.logicStatus]] : []), ...connectionRows],
    details: node.operatorInfo || node.builtinInfo || node.libraryInfo ? definitionRows : []
  };

  return {
    kind: node.kind,
    ...(pinSignals?.length ? { pinSignals } : {}),
    ...(signal ? { signal } : {}),
    summary: [
      ["Kind", node.operatorInfo?.origin === "expression" ? "expression" : node.kind],
      ["Label", node.label],
      ...(signal ? [["Width", signal.width]] : []),
      ["Gate", node.builtinInfo && (node.semanticGateKind ?? node.gateKind) === "blackbox"
        ? node.builtinInfo.category : node.semanticGateKind || node.gateKind || node.title || "-"],
      ["Cell type", node.subtitle || "-"],
      ["Inference", node.semanticInferenceSource || node.inferenceSource || "-"],
      ...compactLibraryRows
    ],
    attributes,
    referencedModuleName,
    referencedModuleDisplayName: node.referencedModuleDisplayName || referencedModuleName,
    moduleAttributes,
    definitionRows,
    definitionPresentation,
    connections,
    hierarchyConnections: inspectParentHierarchyConnections(connections, hierarchyContext),
    traversal: inspectTraversal(graph, node, nodeById)
  };
}

export function inspectGraphPortGroup(graph, portName, kind, options = {}) {
  if (!graph || !["input", "output"].includes(kind)) return null;
  const requestedPath = options.occurrencePath;
  const members = graph.nodes.filter(node => node.kind === kind && (!requestedPath?.length ||
    Array.isArray(node.ref?.occurrencePath) && requestedPath.length === node.ref.occurrencePath.length &&
    requestedPath.every((segment, index) => segment === node.ref.occurrencePath[index])) && (node.ref?.parentName === portName ||
    !node.ref?.parentName && node.ref?.name === portName && (node.ref?.range?.width > 1 || node.busWidth > 1)));
  if (!members.length) return null;
  const byId = new Map(graph.nodes.map(node => [node.id, node])), memberById = new Map(members.map(node => [node.id, node]));
  const peers = new Map(members.map(node => [node.id, []])), output = kind === "input";
  for (const edge of graph.edges) {
    const id = output ? edge.source : edge.target;
    if (!memberById.has(id)) continue;
    peers.get(id).push(createNodeTarget(byId.get(output ? edge.target : edge.source), output ? edge.targetPin : edge.sourcePin));
  }
  const connections = members.map(node => {
    const peerTargets = uniqueTargets(peers.get(node.id)), name = node.ref?.name || node.label;
    return { pin: node.label, direction: output ? "output" : "input", net: node.ref?.displayName || name,
      netTarget: createNetTarget(name, node.ref?.displayName || name), peers: peerTargets.map(target => target.label).join(", ") || "-", peerTargets };
  });
  const first = members[0], label = first.ref?.rootDisplayName || portName;
  const hierarchyContext = createHierarchyInspectionContext(options.hierarchyContext);
  const roots = members.map(node => node.id);
  const traversal = ["fanin", "fanout"].map(direction => describeTraversal(direction === "fanin" ? "Fanin" : "Fanout",
    analyzeGraphCone(graph, null, { direction, startNodeIds: roots }), byId, roots.length));
  return { kind: "port", portName, portKind: kind, portMemberIds: roots,
    signal: portSignal(label, first.ref?.range),
    summary: [["Kind", "port"], ["Name", label], ["Direction", kind], ["Width", first.ref?.range?.width || members.length], ["Visible terminals", members.length]],
    attributes: Array.isArray(first.ref?.attributes) ? first.ref.attributes : [],
    connections, hierarchyConnections: inspectParentHierarchyConnections(connections, hierarchyContext), traversal };
}

function createHierarchyInspectionContext(context) {
  if (!context?.design?.modules || !context.currentModule) return null;
  const occurrencePath = [...(context.occurrencePath || [])];
  const moduleByName = new Map(context.design.modules.map((module) => [module.name, module]));
  const parent = occurrencePath.length
    ? resolveParentOccurrence(moduleByName, context.rootModuleName || context.currentModule.name, occurrencePath, context.design.modules)
    : null;
  // A root inspection still needs child module attributes, but has no
  // parent pins. Skip resolving every connection in the current module.
  if (!parent) return { moduleByName };
  const resolver = createModuleConnectionResolver(context.currentModule);
  const boundaryPorts = new Map();
  for (const port of context.currentModule.ports || []) {
    for (const reference of resolver.getPortEndpoints(port)) {
      if (!reference.unresolved) boundaryPorts.set(reference.name, { port, sequenceIndex: reference.sequenceIndex, width: reference.width });
    }
  }
  return {
    moduleByName,
    currentModule: context.currentModule,
    rootModuleName: context.rootModuleName || context.currentModule.name,
    occurrencePath,
    parent,
    parentResolver: createModuleConnectionResolver(parent.module),
    boundaryPorts,
    portByName: new Map((context.currentModule.ports || []).map((port) => [port.name, port]))
  };
}

function inspectParentHierarchyConnections(connections, context) {
  if (!context?.parent) return [];
  const result = [];
  const seen = new Set();
  for (const connection of connections) {
    const netName = connection.netTarget?.name;
    const boundary = context.boundaryPorts.get(netName);
    const port = boundary?.port || findBoundaryPort(context, netName);
    if (!port) continue;
    const parentPin = context.parent.cell.pins?.find((pin) =>
      pin.pin === port.name || pin.pinDisplayName === port.displayName
    );
    if (!parentPin) continue;
    const references = context.parentResolver.getPinEndpoints(parentPin);
    const reference = references[boundary?.sequenceIndex ?? 0];
    if (!reference || reference.unresolved || boundary && reference.width !== boundary.width) continue;
    const target = createNetTarget(
      reference.name,
      `${context.parent.module.displayName || context.parent.module.name}.${reference.displayName || reference.name}`
    );
    Object.assign(target, {
      moduleName: context.parent.module.name,
      rootModuleName: context.rootModuleName,
      occurrencePath: context.occurrencePath.slice(0, -1)
    });
    const boundaryNetLabel = connection.net || netName;
    const item = {
      scope: "Parent",
      boundary: `${context.currentModule.displayName || context.currentModule.name}.${boundaryNetLabel}`,
      portDirection: port.direction || "unknown",
      flow: hierarchyFlow(port.direction),
      target
    };
    const key = `${item.boundary}:${target.moduleName}:${target.occurrencePath.join("/")}:${target.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

function findBoundaryPort(context, netName) {
  if (!netName) return null;
  const direct = context.portByName.get(netName);
  if (direct) return direct;
  for (const port of context.currentModule.ports || []) {
    if (!port.range || !netName.startsWith(`${port.name}[`) || !netName.endsWith("]")) continue;
    const bit = Number(netName.slice(port.name.length + 1, -1));
    const minimum = Math.min(Number(port.range.msb), Number(port.range.lsb));
    const maximum = Math.max(Number(port.range.msb), Number(port.range.lsb));
    if (Number.isInteger(bit) && bit >= minimum && bit <= maximum) return port;
  }
  return null;
}

function hierarchyFlow(direction) {
  if (direction === "input") return "Fanin";
  if (direction === "output") return "Fanout";
  return "Both";
}

function resolveParentOccurrence(moduleByName, rootModuleName, occurrencePath, modules = null) {
  let module = moduleByName.get(rootModuleName);
  if (!module) return null;
  const moduleList = Array.isArray(modules) ? modules : [...moduleByName.values()];
  for (let index = 0; index < occurrencePath.length; index += 1) {
    const cell = module.cells?.find((item) => item.instance === occurrencePath[index]);
    if (!cell) return null;
    if (index === occurrencePath.length - 1) return { module, cell };
    const localMatch = module.sourceFile
      ? moduleList.find((item) =>
        item.sourceFile === module.sourceFile
        && (item.originalName === cell.type || item.name === cell.type))
      : null;
    module = localMatch || moduleByName.get(cell.type);
    if (!module) return null;
  }
  return null;
}

function inspectTraversal(graph, node, nodeById) {
  const fanin = analyzeGraphCone(graph, node.id, { direction: "fanin" });
  const fanout = analyzeGraphCone(graph, node.id, { direction: "fanout" });
  return [
    describeTraversal("Fanin", fanin, nodeById),
    describeTraversal("Fanout", fanout, nodeById)
  ];
}

function describeTraversal(label, cone, nodeById, rootCount = 1) {
  const immediateTargets = cone.immediateNodeIds
    .map((id) => createNodeTarget(nodeById.get(id)))
    .filter(Boolean);
  return {
    label,
    immediate: cone.immediateNodeIds.map((id) => nodeById.get(id)?.label || id),
    immediateTargets,
    transitiveCount: Math.max(0, cone.nodeIds.length - rootCount),
    maxDepth: cone.maxDepthReached
  };
}

export function inspectGraphNet(graph, netName, options = {}) {
  if (options.signalRange) {
    const query = getSignalConnectionQuery(graph);
    if (query) return inspectSignalRange(graph, options.signalRange, query.query(options.signalRange), options);
  }
  const edges = graph?.edges.filter((edge) => edge.net === netName) || [];
  const nodeById = new Map(graph?.nodes.map((node) => [node.id, node]) || []);
  const hasExpressions = !edges.some(edge => edge.syntheticNet) && graph?.nodes.some(node => node.operatorInfo?.origin === "expression");
  const query = hasExpressions ? getSignalConnectionQuery(graph) : null, range = query?.resolveRange(netName);
  if (range && !edges.length) return inspectSignalRange(graph, range, query.query(range), options);
  const driverEndpoints = uniqueNetEndpoints(edges.map((edge) => ({
    node: nodeById.get(edge.source),
    pin: edge.sourcePin
  })));
  const loadEndpoints = uniqueNetEndpoints(edges.map((edge) => ({
    node: nodeById.get(edge.target),
    pin: edge.targetPin
  })));
  const driverTargets = driverEndpoints.map((endpoint) => endpoint.target);
  const loadTargets = loadEndpoints.map((endpoint) => endpoint.target);
  const drivers = driverTargets.map((target) => target.label);
  const loads = loadTargets.map((target) => target.label);
  const signal = inspectWireSignal(edges, nodeById);
  const netTarget = createNetTarget(netName, edges[0]?.label || netName);
  const hierarchyContext = createHierarchyInspectionContext(options.hierarchyContext);
  const connections = [
    ...driverEndpoints.map((endpoint) => ({
      pin: "driver",
      direction: "output",
      net: edges[0]?.label || netName,
      netTarget,
      peers: endpoint.target.label,
      peerTargets: [endpoint.target]
    })),
    ...loadEndpoints.map((endpoint) => ({
      pin: "load",
      direction: "input",
      net: edges[0]?.label || netName,
      netTarget,
      peers: endpoint.target.label,
      peerTargets: [endpoint.target]
    }))
  ];

  return {
    kind: "net",
    signal,
    summary: [
      ["Kind", "net"],
      ["Name", edges[0]?.label || netName],
      ...(signal ? [["Width", signal.width]] : []),
      ["Driver", drivers.join(", ") || "-"],
      ["Loads", loads.join(", ") || "-"],
      ["Fanout", edges.length]
    ],
    ...(hasExpressions ? inspectExpressionDrivers(range ? expressionDriverNodes(query.queryDrivers(range).matches, nodeById)
      : aliasExpressionDriverNodes(graph, driverEndpoints, nodeById)) : {}),
    attributes: collectNetInspectionAttributes(graph, netName),
    connections,
    hierarchyConnections: inspectParentHierarchyConnections([
      { net: edges[0]?.label || netName, netTarget }
    ], hierarchyContext)
  };
}

function inspectSignalRange(graph, signalRange, result, options) {
  const nodes = new Map((graph.nodes || []).map(node => [node.id, node]));
  const { signalId } = signalRange;
  const span = (graph.edges || []).find(edge => edge.signalSpan?.signalId === signalId)?.signalSpan;
  const displayName = String(span?.rootDisplayName || span?.rootName || signalId || "");
  const makeTarget = (range) => {
    const suffix = formatConnectionRange(range.left, range.right);
    const label = `${displayName}${displayName.startsWith("\\") ? " " : ""}${suffix}`;
    return { ...createNetTarget(`${signalId}${suffix}`, label), signalRange: { signalId, ...range } };
  };
  const target = makeTarget(signalRange), label = target.label;
  const rows = (matches, direction) => matches.map(match => {
    const endpoints = match.projections.length ? match.projections : [match.endpoint];
    const peers = uniqueTargets(endpoints.map(endpoint => createNodeTarget(nodes.get(endpoint?.nodeId), endpoint?.pin)));
    return { pin: direction === "output" ? "driver" : "load", direction, net: label, netTarget: target,
      peers: peers.map(peer => peer.label).join(", ") || match.proof.reason || "-", peerTargets: peers,
      requestedRange: match.requested, sourceRange: match.source, proof: match.proof };
  });
  const drivers = rows(result.drivers.matches, "output"), loads = rows(result.loads.matches, "input");
  const signal = inspectSelectedRange(label, signalRange);
  const inspection = { kind: "net", signalRange: { ...signalRange }, signalConnections: result,
    signal,
    ...inspectExpressionDrivers(expressionDriverNodes(result.drivers.matches, nodes)),
    partial: result.partial, diagnostics: [...result.drivers.diagnostics, ...result.loads.diagnostics],
    summary: [["Kind", "net"], ["Name", label], ...(signal ? [["Width", signal.width]] : []),
      ["Driver", drivers.map(row => row.peers).join(", ") || "-"],
      ["Loads", loads.map(row => row.peers).join(", ") || "-"], ["Coverage", result.partial ? "partial" : "complete"]],
    attributes: collectNetInspectionAttributes(graph, signalRange.signalId), connections: [...drivers, ...loads], hierarchyConnections: [] };
  if (options.summarizeConnections) {
    try {
      const summaries = summarizeSignalConnections(result, inspection.connections, id => nodes.get(id), makeTarget, createNodeTarget);
      if (summaries) inspection.connectionSummaries = summaries;
    } catch (error) {
      if (!options.onSummaryFailure) throw error;
      options.onSummaryFailure(error);
    }
  }
  return inspection;
}

function inspectExpressionDrivers(nodes) {
  const expressions = new Map(nodes.filter(node => node?.operatorInfo?.origin === "expression").map(node => [node.id, node.operatorInfo]));
  if (!expressions.size) return {};
  if (expressions.size > 1) {
    const overview = [["Expression drivers", expressions.size],
      ["Expression details", "Select a driver under Connections to inspect its expression and source."]];
    return { definitionRows: overview, definitionPresentation: { overview, details: [] } };
  }
  const operators = [...expressions].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([, info]) => info);
  const definitionRows = operators.flatMap(inspectOperatorDetails);
  return { definitionRows, definitionPresentation: { overview: operators.flatMap(inspectOperatorOverview), details: definitionRows } };
}

function expressionDriverNodes(matches, nodes) {
  return matches.flatMap(match => [match.endpoint, ...match.projections]).map(endpoint => nodes.get(endpoint?.nodeId));
}

function aliasExpressionDriverNodes(graph, endpoints, nodes) {
  const pending = endpoints.map(({ node }) => node), drivers = [], visited = new Set();
  if (!pending.some(node => node?.kind === "assign")) return pending;
  const incoming = new Map();
  for (const edge of graph.edges || []) {
    if (nodes.get(edge.target)?.kind !== "assign") continue;
    if (!incoming.has(edge.target)) incoming.set(edge.target, []);
    incoming.get(edge.target).push(edge.source);
  }
  for (let cursor = 0; cursor < pending.length; cursor++) {
    const node = pending[cursor];
    if (!node || visited.has(node.id)) continue;
    visited.add(node.id);
    if (node.kind === "assign") for (const id of incoming.get(node.id) || []) pending.push(nodes.get(id));
    else drivers.push(node);
  }
  return drivers;
}

function collectNetInspectionAttributes(graph, netName) {
  const netAttributes = graph?.netAttributes;
  if (!netAttributes || !netName) return [];
  const names = graph?.aliases?.length
    ? [...expandGraphAliases([netName], createGraphAliasIndex(graph, { foldedOnly: true }))]
    : [netName];
  const collected = [];
  const seen = new Set();
  const pushUnique = (entries) => {
    for (const entry of entries || []) {
      const signature = `${entry.category || ""}\u0000${entry.key || ""}\u0000${entry.value ?? ""}\u0000${entry.bitTarget || ""}\u0000${entry.line ?? ""}`;
      if (seen.has(signature)) continue;
      seen.add(signature);
      collected.push(entry);
    }
  };
  for (const name of names) {
    pushUnique(netAttributes[name]);
    const bitMatch = String(name).match(/^(.*)\[-?\d+\]$/);
    if (bitMatch) {
      pushUnique((netAttributes[bitMatch[1]] || []).filter((entry) => !entry.bitTarget || entry.bitTarget === name));
    }
  }
  return collected;
}

function uniqueNetEndpoints(endpoints) {
  const seen = new Set();
  const unique = [];
  const ordered = [...endpoints].sort((left, right) => {
    const leftKey = `${left.node?.id || ""}:${left.pin || ""}`;
    const rightKey = `${right.node?.id || ""}:${right.pin || ""}`;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  for (const endpoint of ordered) {
    const target = createNodeTarget(endpoint.node, endpoint.pin);
    if (!target) continue;
    const key = `${target.kind}:${target.id}:${target.label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ ...endpoint, target });
  }
  return unique;
}

function indexPinEndpoints(node) {
  const endpoints = new Map();
  for (const endpoint of node.pinEndpoints || []) {
    if (!endpoints.has(endpoint.rawPin)) endpoints.set(endpoint.rawPin, []);
    endpoints.get(endpoint.rawPin).push(endpoint);
  }
  return endpoints;
}

function getNodeConnections(graph, node, nodeById, endpoints) {
  if (node.kind === "hub") return getHubConnections(graph, node, nodeById);

  // Index only the selected node's incident pins. Keep edge order and both
  // directions of a self-loop, including multiple nets on the same pin.
  const inputs = new Map(), outputs = new Map();
  function add(index, pin, edge) {
    if (!index.has(pin)) index.set(pin, []);
    index.get(pin).push(edge);
  }
  for (const edge of graph?.edges || []) {
    if (edge.source === node.id) add(outputs, edge.sourcePin, edge);
    if (edge.target === node.id) add(inputs, edge.targetPin, edge);
  }
  function inspectPin(pinName, netLabel, netName, direction) {
    const matches = (direction === "output" ? outputs : inputs).get(pinName) || [];
    const edges = netName ? matches.filter(edge => edge.net === netName) : matches;
    return describePin(nodeById, edges, pinName, netLabel, netName, direction);
  }

  if (node.kind === "cell") {
    return (node.ref?.pins || []).flatMap((pin) => {
      const pinName = pin.pinDisplayName || pin.pin;
      const direction = node.pinDirections?.[pinName]?.direction ||
        node.pinDirections?.[pin.pin]?.direction ||
        (outputs.has(pinName) ? "output" : "input");
      const references = node.pinEndpoints === undefined ? getPinConnectionEndpoints(pin) : endpoints.get(pin.pin) || [];
      if (references.length === 0) return [inspectPin(pinName, pin.netDisplayName || pin.net, pin.net, direction)];
      return references.map((reference) => inspectPin(reference.pin,
        reference.displayName, reference.name, direction));
    });
  }

  if (node.kind === "assign") {
    if (node.assignConnections !== undefined) return node.assignConnections.flatMap(({ lhs, rhs, inputPin, outputPin }) => [
      inspectPin(inputPin, rhs?.displayName, rhs?.name, "input"),
      inspectPin(outputPin, lhs?.displayName, lhs?.name, "output")
    ]);
    return [
      inspectPin("I", node.ref?.rhsDisplayName || node.ref?.rhs, node.ref?.rhs, "input"),
      inspectPin("Z", node.ref?.lhsDisplayName || node.ref?.lhs, node.ref?.lhs, "output")
    ];
  }

  if (node.kind === "input" || node.kind === "focus-input" || node.kind === "implicit" || node.kind === "constant") {
    const netName = node.ref?.name || node.ports?.[0]?.pin || node.label;
    return [inspectPin(node.label, node.label, netName, "output")];
  }

  if (node.kind === "output" || node.kind === "focus-output") {
    const netName = node.ref?.name || node.ports?.[0]?.pin || node.label;
    return [inspectPin(node.label, node.label, netName, "input")];
  }

  return [];
}

function getHubConnections(graph, node, nodes) {
  const groups = new Map();
  for (const edge of graph?.edges || []) {
    const incoming = edge.target === node.id;
    if (!incoming && edge.source !== node.id) continue;
    const direction = incoming ? "input" : "output";
    const pin = incoming ? edge.targetPin : edge.sourcePin;
    const key = JSON.stringify([direction, pin, edge.net]);
    if (!groups.has(key)) groups.set(key, { pin, direction, net: edge.label || edge.net,
      netTarget: createNetTarget(edge.net, edge.label || edge.net), peerTargets: [] });
    const neighbor = nodes.get(incoming ? edge.source : edge.target);
    const peer = createNodeTarget(neighbor, incoming ? edge.sourcePin : edge.targetPin);
    // Keep the tap as the navigation target and qualify its generic label
    // with the actual terminal already recorded by the bus projection.
    const adapter = neighbor?.busAdapter;
    const terminal = adapter && nodes.get(adapter.nodeId);
    if (terminal) peer.terminalLabel = describeEndpoint(terminal, adapter.pin);
    if (peer) groups.get(key).peerTargets.push(peer);
  }
  const compare = (left, right) => left < right ? -1 : left > right ? 1 : 0;
  return [...groups.values()].sort((left, right) => compare(left.direction, right.direction) ||
    compare(left.pin, right.pin) || compare(left.netTarget?.name, right.netTarget?.name)).map(row => {
    const peerTargets = uniqueTargets(row.peerTargets.sort((left, right) => compare(left.id, right.id) || compare(left.label, right.label)));
    return { ...row, peerTargets, peers: peerTargets.map(target => target.label).join(", ") || "-" };
  });
}

function describePin(nodeById, edges, pinName, netLabel, netName, direction) {
  const peers = direction === "output"
    ? edges.map((edge) => createNodeTarget(nodeById.get(edge.target), edge.targetPin))
    : edges.map((edge) => createNodeTarget(nodeById.get(edge.source), edge.sourcePin));
  const peerTargets = uniqueTargets(peers);
  const targetNetName = edges[0]?.net || netName;

  return {
    pin: pinName,
    direction: direction || "unknown",
    net: netLabel || edges[0]?.label || netName || "-",
    netTarget: createNetTarget(targetNetName, netLabel || edges[0]?.label || targetNetName),
    peers: peerTargets.map((target) => target.label).join(", ") || "-",
    peerTargets
  };
}

function describeEndpoint(node, pin) {
  if (!node) {
    return "-";
  }
  return pin ? `${node.label}.${pin}` : node.label;
}

function createNodeTarget(node, pin = null) {
  if (!node) return null;
  return {
    kind: "node",
    id: node.id,
    label: describeEndpoint(node, pin)
  };
}

function createNetTarget(name, label) {
  if (!name || name === "-") return null;
  return {
    kind: "net",
    name,
    label: label || name
  };
}

function uniqueTargets(targets) {
  const seen = new Set();
  return targets.filter((target) => {
    if (!target) return false;
    const key = `${target.moduleName || ""}:${(target.occurrencePath || []).join("/")}:${target.kind}:${target.id || target.name}:${target.label}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
