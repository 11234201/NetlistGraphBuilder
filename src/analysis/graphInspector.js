import { analyzeGraphCone } from "./graphCone.js";
import { createGraphAliasIndex, expandGraphAliases } from "./aliasNormalizer.js";
import { createEndpointReader, createFoldedPinSource, endpointScope, inspectPinGroupEvidence, inspectPortLabels, pinSlotEvidence, qualifyAdapterTarget } from "./inspector_connection_evidence.js";
import { getPinConnectionEndpoints } from "../netlist/pin_connections.js";
import { resolveOccurrenceParameterEnvironment } from "../netlist/parameter_occurrence.js";
import { createModuleConnectionResolver } from "../netlist/connection_resolver.js";
import { getSignalConnectionQuery } from "../netlist/signal_connection_query.js";
import { inspectOperatorDetails, inspectOperatorOverview } from "./operator_inspection.js";
import { formatConnectionRange, summarizeSignalConnections } from "./signal_connection_summaries.js";
import { inspectPinSignals, inspectSelectedRange, inspectWireSignal, portSignal } from "./signal_inspection.js";

export function inspectGraphNode(graph, node, options = {}) {
  if (!node) {
    return null;
  }
  const hierarchyContext = createHierarchyInspectionContext(options.hierarchyContext, graph);
  const slotEdges = node.kind === "cell" ? [] : null;
  const { nodeById, endpoints, connections } = prepareNodeConnections(graph, node, slotEdges);
  const signal = node.signalFragment || node.signalJoin ? { name: node.label, width: node.busWidth }
    : ["input", "output"].includes(node.kind) && node.ref?.bitIndex === undefined
      ? portSignal(node.ref?.displayName || node.label, node.ref?.range) : null;
  let pinSignals, pinGroupEvidence;
  if (node.kind === "cell") {
    try {
      const signals = inspectPinSignals(graph, node, endpoints);
      if (signals.length) {
        pinGroupEvidence = inspectPinGroupEvidence(slotEdges, connections, nodeById);
        pinSignals = signals;
      }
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
    ...(["input", "output"].includes(node.kind) && { portDirection: node.ref?.direction || node.kind }),
    ...(pinSignals && { pinSignals, pinGroupEvidence }),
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
    connections, portLabels: inspectPortLabels(connections, nodeById),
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
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  const incident = new Map(members.map(node => [node.id, []])), output = kind === "input";
  for (const edge of graph.edges) incident.get(output ? edge.source : edge.target)?.push(edge);
  const connections = members.map(node => {
    const name = node.ref?.name || node.label;
    return describePin(byId, incident.get(node.id), node.label, node.ref?.displayName || name, name,
      output ? "output" : "input");
  });
  const first = members[0], label = first.ref?.rootDisplayName || portName;
  const hierarchyContext = createHierarchyInspectionContext(options.hierarchyContext, graph);
  const roots = members.map(node => node.id);
  const traversal = ["fanin", "fanout"].map(direction => describeTraversal(direction === "fanin" ? "Fanin" : "Fanout",
    analyzeGraphCone(graph, null, { direction, startNodeIds: roots }), byId, roots.length));
  return { kind: "port", portName, portKind: kind, portDirection: first.ref?.direction || kind, portMemberIds: roots,
    signal: portSignal(label, first.ref?.range),
    summary: [["Kind", "port"], ["Name", label], ["Direction", kind], ["Width", first.ref?.range?.width || members.length], ["Visible terminals", members.length]],
    attributes: Array.isArray(first.ref?.attributes) ? first.ref.attributes : [],
    connections, portLabels: inspectPortLabels(connections, byId),
    hierarchyConnections: inspectParentHierarchyConnections(connections, hierarchyContext), traversal };
}

function createHierarchyInspectionContext(context, graph) {
  if (!context?.design?.modules || !context.currentModule) return null;
  const moduleByName = new Map(context.design.modules.map(module => [module.name, module]));
  if (!context.occurrencePath?.length || !context.rootModuleName) return { moduleByName };
  const parent = context.readParentBindings ? context.readParentBindings() : rawParentBindings(context, moduleByName);
  if (!parent) return { moduleByName };
  const byNet = new Map(), bySignal = new Map();
  let hasCompact = false;
  for (const endpoint of parent.endpoints) {
    const signalId = parent.getSignalId(endpoint.rootName || endpoint.parentName || endpoint.name);
    byNet.set(endpoint.name, endpoint);
    if (!bySignal.has(signalId)) bySignal.set(signalId, []);
    bySignal.get(signalId).push(endpoint);
    if (endpoint.width > 1) hasCompact = true;
  }
  return { ...context, moduleByName, parent, bySignal, byNet, hasCompact, graph };
}

function inspectParentHierarchyConnections(connections, context) {
  if (!context?.parent) return [];
  const { currentModule, parent, byNet, bySignal, rootModuleName } = context;
  const occurrencePath = context.occurrencePath.slice(0, -1);
  const seen = new Set(), requested = new Set(), result = [];
  for (const connection of connections) {
    const netTarget = connection.originalNetTarget || connection.netTarget;
    const name = netTarget?.name;
    if (!name || requested.has(name)) continue;
    requested.add(name);
    const direct = byNet.get(name);
    // Compact parent templates can meet a detailed child graph. Resolve
    // canonical signal identity before interpreting any selector.
    const range = netTarget.signalRange || (!direct && !bySignal.has(name) && context.hasCompact
      ? getSignalConnectionQuery(context.graph)?.resolveRange(name) : null);
    const endpoints = range ? bySignal.get(range.signalId) : direct ? [direct] : bySignal.get(name);
    if (!endpoints) continue;
    for (const endpoint of endpoints) {
      const bit = endpoint.bitIndex;
      if (range && Number.isSafeInteger(bit) &&
          (bit < Math.min(range.left, range.right) || bit > Math.max(range.left, range.right))) continue;
      const reference = parent.references.get(endpoint.name);
      const sliced = range && endpoint.width > 1 ? sliceParentBinding(endpoint, reference, range, parent.getParentSignalId) : null;
      const boundary = sliced?.boundary || endpoint.displayName || endpoint.name;
      const actual = sliced ? sliced.reference : reference;
      const key = JSON.stringify([endpoint.name, sliced?.range, actual?.name]);
      if (seen.has(key)) continue;
      seen.add(key);
      const target = actual && !endpoint.unresolved && !actual.unresolved && !actual.literal
        ? createNetTarget(actual.name, `${parent.moduleDisplayName}.${actual.displayName || actual.name}`) : null;
      if (target) Object.assign(target, { moduleName: parent.moduleName, rootModuleName, occurrencePath });
      const direction = endpoint.direction || "unknown";
      result.push({
        scope: "Parent", boundary: `${currentModule.displayName || currentModule.name}.${boundary}`,
        portDirection: direction, flow: direction === "input" ? "Fanin" : direction === "output" ? "Fanout" : "Both",
        target, ...(!target && { reason: "Unresolved parent binding" })
      });
    }
  }
  return result;
}

// A whole-to-whole binding needs no materialized bit list. Translate only
// the requested interval, using each declaration's own left-to-right order.
function sliceParentBinding(endpoint, reference, range, getParentSignalId) {
  const { left, right } = range;
  const from = (left - endpoint.left) * Math.sign(endpoint.right - endpoint.left);
  const to = (right - endpoint.left) * Math.sign(endpoint.right - endpoint.left);
  const suffix = formatConnectionRange(left, right);
  const label = (name, bits) => `${name}${name.startsWith("\\") ? " " : ""}${bits}`;
  const selection = { range, boundary: label(endpoint.displayName || endpoint.name, suffix) };
  if (!reference || reference.width !== endpoint.width || !Number.isSafeInteger(reference.left) ||
      !Number.isSafeInteger(reference.right) || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) ||
      Math.min(from, to) < 0 || Math.max(from, to) >= endpoint.width) return selection;
  const step = Math.sign(reference.right - reference.left);
  const bits = formatConnectionRange(reference.left + step * from, reference.left + step * to);
  const canonical = reference.rootName ? getParentSignalId(reference.rootName) : reference.name;
  return { ...selection, reference: { ...reference, name: canonical + bits,
    displayName: label(reference.rootDisplayName || reference.displayName || reference.name, bits) } };
}

// Standalone analysis callers can supply a raw module context without the
// workbench's template reader. Accept only complete equal-width pairs from
// the two occurrence-specific resolvers, under their normal detail budgets.
function rawParentBindings(context, moduleByName) {
  const { currentModule, rootModuleName, occurrencePath, design } = context;
  let module = moduleByName.get(rootModuleName);
  for (const [index, segment] of occurrencePath.entries()) {
    const cells = module?.cells?.filter(cell => cell.instance === segment);
    if (cells?.length !== 1) return null;
    const [cell] = cells;
    const child = (module.sourceFile && design.modules.find(item => item.sourceFile === module.sourceFile &&
      (item.originalName === cell.type || item.name === cell.type))) || moduleByName.get(cell.type);
    if (!child || cell.blackbox) return null;
    if (index + 1 < occurrencePath.length) { module = child; continue; }
    if (child.name !== currentModule.name) return null;
    const resolver = (owner, path) => {
      const parameterEnvironment = resolveOccurrenceParameterEnvironment(owner, design.modules, rootModuleName, path);
      return parameterEnvironment && createModuleConnectionResolver(owner, { parameterEnvironment, connectionMode: "bits" });
    };
    const source = resolver(module, occurrencePath.slice(0, -1)), destination = resolver(child, occurrencePath);
    if (!source || !destination) return null;
    const pins = new Map(), endpoints = [], references = new Map();
    for (const pin of cell.pins || []) pins.set(pin.pin, pins.has(pin.pin) ? null : pin);
    for (const port of child.ports || []) {
      const slots = destination.getPortEndpoints(port), pin = pins.get(port.name);
      for (const slot of slots) endpoints.push(slot);
      if (!pin || source.getPinWidth(pin) !== destination.getPortSequence(port).width) continue;
      const actual = source.getPinEndpoints(pin);
      if (actual.length !== slots.length) continue;
      for (const [position, slot] of slots.entries()) {
        const ref = actual[position];
        if (!ref.connectionRepetitions && slot.sequenceIndex === ref.sequenceIndex && slot.width === ref.width) {
          references.set(slot.name, ref);
        }
      }
    }
    return { moduleName: module.name, moduleDisplayName: module.displayName || module.name,
      endpoints, references, getSignalId: destination.getSignalId, getParentSignalId: source.getSignalId };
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
  const hasExpressions = !edges.some(edge => edge.syntheticNet) && graph?.nodes.some(node => node.operatorInfo?.origin === "expression");
  const query = hasExpressions || !edges.length ? getSignalConnectionQuery(graph) : null;
  const range = query?.resolveRange(netName);
  if (range && !edges.length) {
    const result = query.query(range);
    if (hasExpressions || result.drivers.matches.length || result.loads.matches.length) {
      return inspectSignalRange(graph, range, result, options);
    }
  }
  const nodeById = new Map(graph?.nodes.map((node) => [node.id, node]) || []);
  const readEndpoint = createEndpointReader();
  const driverEndpoints = uniqueNetEndpoints(edges.map((edge) => ({
    node: nodeById.get(edge.source),
    pin: edge.sourcePin
  })), readEndpoint);
  const loadEndpoints = uniqueNetEndpoints(edges.map((edge) => ({
    node: nodeById.get(edge.target),
    pin: edge.targetPin
  })), readEndpoint);
  const driverTargets = driverEndpoints.map((endpoint) => endpoint.target);
  const loadTargets = loadEndpoints.map((endpoint) => endpoint.target);
  const drivers = driverTargets.map((target) => target.label);
  const loads = loadTargets.map((target) => target.label);
  const signal = inspectWireSignal(edges, nodeById);
  const netTarget = createNetTarget(netName, edges[0]?.label || netName);
  const hierarchyContext = createHierarchyInspectionContext(options.hierarchyContext, graph);
  const connections = [
    ...driverEndpoints.map((endpoint) => ({
      pin: "driver",
      direction: "output",
      net: edges[0]?.label || netName,
      netTarget,
      endpoint: endpoint.evidence, rawPin: endpoint.evidence.rawPin,
      peers: endpoint.target.label,
      peerTargets: [endpoint.target]
    })),
    ...loadEndpoints.map((endpoint) => ({
      pin: "load",
      direction: "input",
      net: edges[0]?.label || netName,
      netTarget,
      endpoint: endpoint.evidence, rawPin: endpoint.evidence.rawPin,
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
    connections, portLabels: inspectPortLabels(connections, nodeById),
    ...(graph?.diagnostics?.some(item => item.code === "net-multiple-drivers" && item.net === netName &&
      item.driverCount > 1) && { driverConflict: true }),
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
    const netTarget = makeTarget(match.requested);
    const peers = uniqueTargets(endpoints.map(endpoint => createNodeTarget(nodes.get(endpoint?.nodeId), endpoint?.pin,
      match.proof.kind === "exact-slot" ? { signalId, ...endpoint.requested } : null)));
    return { pin: direction === "output" ? "driver" : "load", direction, net: netTarget.label, netTarget,
      peers: peers.map(peer => peer.label).join(", ") || match.proof.reason || "-", peerTargets: peers,
      rawPin: match.endpoint?.rawPin, selectedRange: target.signalRange,
      endpoint: { ...match.endpoint, ...endpointScope(nodes.get(match.endpoint?.nodeId)) },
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
    attributes: collectNetInspectionAttributes(graph, signalRange.signalId), connections: [...drivers, ...loads],
    hierarchyConnections: inspectParentHierarchyConnections([{ netTarget: target }], createHierarchyInspectionContext(options.hierarchyContext, graph)) };
  inspection.portLabels = inspectPortLabels(inspection.connections, nodes);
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

function uniqueNetEndpoints(endpoints, readEndpoint) {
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
    const key = JSON.stringify([target.kind, target.id, endpoint.pin]);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ ...endpoint, target, evidence: readEndpoint(endpoint.node, endpoint.pin) });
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

// Validate a link against its origin without computing traversal or inference details.
export function readNodeConnections(graph, node) {
  return { connections: node ? prepareNodeConnections(graph, node).connections : [] };
}

function prepareNodeConnections(graph, node, slotEdges) {
  const nodeById = new Map((graph?.nodes || []).map(item => [item.id, item]));
  const endpoints = node.kind === "cell" ? indexPinEndpoints(node) : null;
  return { nodeById, endpoints, connections: getNodeConnections(graph, node, nodeById, endpoints, slotEdges) };
}

function getNodeConnections(graph, node, nodeById, endpoints, slotEdges) {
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
  const foldedSource = createFoldedPinSource(graph);
  function inspectPin(pinName, netLabel, netName, direction) {
    const matches = (direction === "output" ? outputs : inputs).get(pinName) || [];
    const edges = netName ? matches.filter(edge => {
      const connected = direction === "output" ? foldedSource(edge) ?? edge.net : edge.net;
      return connected === netName;
    }) : matches;
    slotEdges?.push(edges);
    return describePin(nodeById, edges, pinName, netLabel, netName, direction);
  }

  if (node.kind === "cell") {
    return (node.ref?.pins || []).flatMap((pin) => {
      const pinName = pin.pinDisplayName || pin.pin;
      const direction = node.pinDirections?.[pinName]?.direction ||
        node.pinDirections?.[pin.pin]?.direction ||
        (outputs.has(pinName) ? "output" : "input");
      const references = node.pinEndpoints === undefined ? getPinConnectionEndpoints(pin) : endpoints.get(pin.pin) || [];
      if (references.length === 0) return [{ ...inspectPin(pinName, pin.netDisplayName || pin.net, pin.net, direction),
        ...pinSlotEvidence(pin.pin, pinName) }];
      return references.map(reference => ({
        ...inspectPin(reference.pin, reference.displayName, reference.name, direction),
        ...pinSlotEvidence(pin.pin, reference.pin, reference)
      }));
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
    if (peer) groups.get(key).peerTargets.push(qualifyAdapterTarget(peer, neighbor, nodes));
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
  const folded = netName && edges.some(edge => edge.net !== netName);
  const targets = folded ? [...new Map(edges.map(edge => [edge.net, createNetTarget(edge.net, edge.label || edge.net)]))
    .values()].filter(Boolean).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : [];
  const primary = targets.find(target => target.name === netName) || targets[0];
  return {
    pin: pinName,
    direction: direction || "unknown",
    net: netLabel || edges[0]?.label || netName || "-",
    netTarget: primary || createNetTarget(edges[0]?.net || netName, netLabel || edges[0]?.label || netName),
    ...(folded && { originalNetTarget: createNetTarget(netName, netLabel || netName) }),
    ...(targets.length > 1 && { netTargets: targets }),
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

function createNodeTarget(node, pin = null, signalRange = undefined) {
  if (!node) return null;
  return {
    kind: "node",
    id: node.id,
    label: describeEndpoint(node, pin),
    ...(node.kind === "cell" && pin && signalRange !== null && { terminalId: pin }),
    ...(signalRange && { signalRange })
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
    const key = JSON.stringify([target.moduleName, target.occurrencePath, target.kind, target.id || target.name,
      target.terminalId, target.signalRange, target.label]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
