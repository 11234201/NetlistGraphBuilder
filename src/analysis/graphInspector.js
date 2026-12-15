import { summarizeGraphCone } from "./graphCone.js";
import { graphNodeIndex, graphNetEdges, firstSignalSpan, graphHasExpressions,
  hasDriverConflict, incidentEdges, portCandidates } from "./inspector_graph_index.js";
import { inspectNetAttributes, inspectNodeAttributes, inspectPortAttributes } from "./inspection_attributes.js";
import { createEndpointReader, createFoldedPinSource, endpointScope, inspectPinGroupEvidence, inspectPortLabels, pinSlotEvidence, qualifyAdapterTarget } from "./inspector_connection_evidence.js";
import { getPinConnectionEndpoints } from "../netlist/pin_connections.js";
import { resolveOccurrenceParameterEnvironment } from "../netlist/parameter_occurrence.js";
import { createModuleConnectionResolver } from "../netlist/connection_resolver.js";
import { getSignalConnectionQuery } from "../netlist/signal_connection_query.js";
import { collectionRecordBudget } from "../netlist/connection_record_budget.js";
import { inspectDefinition } from "./definition_inspection.js";
import { displayedOutputCoverage, inspectOutputCoverage } from "./output_coverage.js";
import { createRangeTarget, formatConnectionRange, rangeLabel, summarizeSignalConnections } from "./signal_connection_summaries.js";
import { inspectPinSignals, inspectSelectedRange, inspectWireSignal, portSignal } from "./signal_inspection.js";

export function inspectGraphNode(graph, node, options = {}) {
  if (!node) {
    return null;
  }
  if (node.outputCoverage && node.logicalNodeIds?.length) {
    return inspectGraphPortGroup(graph, node.ref.name, node.kind, { ...options,
      occurrencePath: node.ref.occurrencePath, displayPort: node });
  }
  const slotEdges = node.kind === "cell" ? [] : null;
  const { nodeById, endpoints, connections } = prepareNodeConnections(graph, node, slotEdges);
  const coverage = displayedOutputCoverage(node, options.displayGraph);
  const port = coverage && inspectOutputCoverage(coverage, [node], connections);
  const signal = node.signalFragment || node.signalJoin ? { name: node.label, width: node.busWidth }
    : coverage && Number.isSafeInteger(node.ref.bitIndex) ? { name: node.label, width: 1 }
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
  const referencedModuleName = node.referencedModuleName || null;
  const attributes = inspectNodeAttributes(node, {
    // Only legacy graphs without embedded module attributes need this index.
    get moduleByName() {
      const modules = options.hierarchyContext?.design?.modules || [];
      return new Map(modules.map(module => [module.name, module]));
    }
  }, options);
  const definition = inspectDefinition(node, signal);
  if (port) {
    definition.summary.push(...port.coverageRows);
    definition.displaySummary.push(...port.coverageRows);
  }
  return {
    kind: node.kind,
    ...definition, ...port,
    ...(["input", "output"].includes(node.kind) && { portDirection: node.ref?.direction || node.kind }),
    ...(pinSignals && { pinSignals, pinGroupEvidence }),
    ...(signal && { signal }),
    ...attributes,
    referencedModuleName,
    referencedModuleDisplayName: node.referencedModuleDisplayName || referencedModuleName,
    connections, portLabels: inspectPortLabels(connections, nodeById),
    hierarchyConnections: inspectParentHierarchyConnections(graph, options.hierarchyContext, connections),
    traversal: inspectTraversal(graph, [node.id], nodeById)
  };
}

export function inspectGraphPortGroup(graph, portName, kind, options = {}) {
  if (!graph || !["input", "output"].includes(kind)) return null;
  const requestedPath = options.occurrencePath;
  const members = portCandidates(graph, portName).filter(node => node.kind === kind && (!requestedPath?.length ||
    Array.isArray(node.ref?.occurrencePath) && requestedPath.length === node.ref.occurrencePath.length &&
    requestedPath.every((segment, index) => segment === node.ref.occurrencePath[index])) && (node.ref?.parentName === portName ||
    !node.ref?.parentName && node.ref?.name === portName && (node.ref?.range?.width > 1 || node.busWidth > 1)));
  if (!members.length) return null;
  const byId = graphNodeIndex(graph);
  const output = kind === "input";
  const connections = members.map(node => {
    const name = node.ref?.name || node.label;
    const edges = incidentEdges(graph, node.id).filter(edge => (output ? edge.source : edge.target) === node.id);
    return describePin(byId, edges, node.label, node.ref?.displayName || name, name,
      output ? "output" : "input");
  });
  const first = members[0], label = first.ref?.rootDisplayName || portName;
  const roots = members.map(node => node.id);
  const traversal = inspectTraversal(graph, roots, byId);
  const coverage = displayedOutputCoverage(options.displayPort || first, options.displayGraph);
  const port = coverage && inspectOutputCoverage(coverage, members, connections);
  const summary = [["Kind", "port"], ["Name", label], ["Direction", kind], ["Width", first.ref?.range?.width || members.length],
    ["Visible terminals", coverage?.visible.length ?? members.length]];
  return { kind: "port", portName, portKind: kind, portDirection: first.ref?.direction || kind, portMemberIds: roots,
    signal: portSignal(label, first.ref?.range),
    summary: port ? [...summary, ...port.coverageRows] : summary,
    ...(port && { ...port, displaySummary: port.coverageRows }),
    ...inspectPortAttributes(graph, portName, members, options),
    connections, portLabels: inspectPortLabels(connections, byId),
    hierarchyConnections: inspectParentHierarchyConnections(graph, options.hierarchyContext, connections), traversal };
}

function inspectParentHierarchyConnections(graph, context, connections) {
  if (!context?.occurrencePath?.length || !context.rootModuleName || !context.currentModule || !context.design?.modules) return [];
  const { currentModule, rootModuleName } = context;
  const parent = context.readParentBindings ? context.readParentBindings() : rawParentBindings(context);
  if (!parent) return [];
  const byNet = new Map(), bySignal = new Map();
  let hasCompact = false;
  for (const endpoint of parent.endpoints) {
    const signalId = parent.getSignalId(endpoint.rootName || endpoint.parentName || endpoint.name);
    byNet.set(endpoint.name, endpoint);
    appendToGroup(bySignal, signalId, endpoint);
    if (endpoint.width > 1) hasCompact = true;
  }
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
    const range = netTarget.signalRange || (!direct && !bySignal.has(name) && hasCompact
      ? getSignalConnectionQuery(graph)?.resolveRange(name) : null);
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
  const selection = { range, boundary: rangeLabel(endpoint.displayName || endpoint.name, suffix) };
  if (!reference || reference.width !== endpoint.width || !Number.isSafeInteger(reference.left) ||
      !Number.isSafeInteger(reference.right) || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) ||
      Math.min(from, to) < 0 || Math.max(from, to) >= endpoint.width) return selection;
  const step = Math.sign(reference.right - reference.left);
  const bits = formatConnectionRange(reference.left + step * from, reference.left + step * to);
  const canonical = reference.rootName ? getParentSignalId(reference.rootName) : reference.name;
  return { ...selection, reference: { ...reference, name: canonical + bits,
    displayName: rangeLabel(reference.rootDisplayName || reference.displayName || reference.name, bits) } };
}

// Standalone analysis callers can supply a raw module context without the
// workbench's template reader. Accept only complete equal-width pairs from
// the two occurrence-specific resolvers, under their normal detail budgets.
function rawParentBindings({ currentModule, rootModuleName, occurrencePath, design }) {
  const moduleByName = new Map(design.modules.map(module => [module.name, module]));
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

function inspectTraversal(graph, roots, nodeById) {
  return ["fanin", "fanout"].map(direction => {
    const cone = summarizeGraphCone(graph, roots, direction, nodeById);
    const immediate = [], immediateTargets = [];
    for (const id of cone.immediateNodeIds) {
      const node = nodeById.get(id);
      immediate.push(node?.label || id);
      const target = createNodeTarget(node);
      if (target) immediateTargets.push(target);
    }
    return { label: direction === "fanin" ? "Fanin" : "Fanout", immediate, immediateTargets,
      transitiveCount: Math.max(0, cone.nodeCount - roots.length), maxDepth: cone.maxDepthReached };
  });
}

export function inspectGraphNet(graph, netName, options = {}) {
  if (options.signalRange) {
    const query = getSignalConnectionQuery(graph);
    if (query) return inspectSignalRange(graph, options.signalRange, query.query(options.signalRange), options);
  }
  const edges = graphNetEdges(graph, netName);
  const hasExpressions = !edges.some(edge => edge.syntheticNet) && graphHasExpressions(graph);
  const needsIntervals = !edges.length || edges.some(edge => edge.signalSpan);
  // Named wires can use materialized metadata, but must not force a lazy
  // interval provider to load. Collection warnings also live on the graph.
  const facts = needsIntervals ? Object.getOwnPropertyDescriptor(graph, "signalConnections")?.value : null;
  const query = hasExpressions || !edges.length || facts?.wiring?.length
    ? getSignalConnectionQuery(graph) : null;
  const range = query?.resolveRange(netName);
  if (range && !edges.length) {
    const result = query.query(range);
    if (hasExpressions || result.drivers.matches.length || result.loads.matches.length) {
      return inspectSignalRange(graph, range, result, options);
    }
  }
  const nodes = graphNodeIndex(graph);
  const label = edges[0]?.label || netName;
  const target = createNetTarget(netName, label);
  const readEndpoint = createEndpointReader();
  function wireRows(driver) {
    // De-duplicate before sorting: fanout can repeat a driver thousands of times.
    const unique = new Map();
    for (const edge of edges) {
      const node = nodes.get(driver ? edge.source : edge.target);
      const pin = driver ? edge.sourcePin : edge.targetPin;
      if (!node) continue;
      const key = JSON.stringify([node.id, pin]);
      if (!unique.has(key)) unique.set(key, { node, pin, order: node.id + ":" + (pin || "") });
    }
    return [...unique.values()].sort((a, b) => compare(a.order, b.order)).map(({ node, pin }) =>
      netRow(driver, label, target, readEndpoint(node, pin), [createNodeTarget(node, pin)]));
  }
  const drivers = wireRows(true);
  const expressions = hasExpressions && (range ? expressionDriverNodes(query.queryDrivers(range).matches, nodes)
    : aliasExpressionDriverNodes(graph, drivers, nodes));
  const inspection = describeNet(graph, nodes, options, {
    target, label, selection: edges[0]?.signalSpan || netName, signal: inspectWireSignal(edges, nodes),
    drivers, loads: wireRows(false),
    expressions, statistic: ["Fanout", edges.length],
    recordBudget: needsIntervals ? query?.recordBudget ?? collectionRecordBudget(facts ?? graph) : null
  });
  if (hasDriverConflict(graph, netName)) inspection.driverConflict = true;
  return inspection;
}

function netRow(driver, net, netTarget, endpoint, peerTargets, reason = "-") {
  return {
    pin: driver ? "driver" : "load", direction: driver ? "output" : "input",
    net, netTarget, endpoint, rawPin: endpoint.rawPin, peerTargets,
    peers: peerTargets.map(peer => peer.label).join(", ") || reason
  };
}

function describeNet(graph, nodes, options, { target, label, selection, signal, drivers, loads, expressions, statistic, recordBudget }) {
  const connections = [...drivers, ...loads];
  // Keep the original implicit adjacency in the connection evidence. It
  // must not appear as a real source in the remote summary of a single bit.
  const sources = drivers.filter(row => row.endpoint.kind !== "implicit");
  return {
    kind: "net", signal,
    ...(recordBudget && { partial: true, recordBudget }),
    summary: [
      ["Kind", "net"], ["Name", label], ...(signal ? [["Width", signal.width]] : []),
      ["Driver", sources.map(row => row.peers).join(", ") || "-"],
      ["Loads", loads.map(row => row.peers).join(", ") || "-"],
      ...(statistic[0] === "Coverage" ? [] : recordBudget ? [["Coverage", "partial"]]
        : drivers.length && !sources.length ? [["Coverage", "undriven"]] : []), statistic,
      ...(recordBudget ? [["Interval records", recordBudget.stage === "query" ? "Query limit reached" : "Collection limit reached"]] : [])
    ],
    ...(expressions && inspectExpressionDrivers(expressions)),
    ...inspectNetAttributes(graph, selection, options),
    connections, portLabels: inspectPortLabels(connections, nodes),
    hierarchyConnections: inspectParentHierarchyConnections(graph, options.hierarchyContext, [{ netTarget: target }])
  };
}

function inspectSignalRange(graph, signalRange, result, options) {
  const nodes = graphNodeIndex(graph);
  const { signalId } = signalRange;
  const declarations = graph.signalConnections?.declarations;
  const declaration = Object.hasOwn(declarations || {}, signalId) && declarations[signalId];
  const span = !declaration?.displayName && firstSignalSpan(graph, signalId);
  const displayName = String(declaration?.displayName || span?.rootDisplayName || span?.rootName || signalId || "");
  const makeTarget = range => createRangeTarget(signalId, displayName, range);
  const target = makeTarget(signalRange), label = target.label;
  const rows = (matches, driver) => matches.map(match => {
    const endpoints = match.projections.length ? match.projections : [match.endpoint];
    const netTarget = makeTarget(match.requested);
    const peers = uniqueTargets(endpoints.map(endpoint => createNodeTarget(nodes.get(endpoint?.nodeId), endpoint?.pin,
      match.proof.kind === "exact-slot" ? { signalId, ...endpoint.requested } : null)));
    const endpoint = { ...match.endpoint, ...endpointScope(nodes.get(match.endpoint?.nodeId)) };
    return {
      ...netRow(driver, netTarget.label, netTarget, endpoint, peers, match.proof.reason || "-"),
      selectedRange: target.signalRange, requestedRange: match.requested, sourceRange: match.source, proof: match.proof
    };
  });
  const segments = result.drivers.segments;
  const coverage = result.partial ? "partial" : !segments.some(segment => segment.driverCount === 0)
    ? "complete" : segments.some(segment => segment.driverCount > 0) ? "partly undriven" : "undriven";
  const inspection = describeNet(graph, nodes, options, {
    target, label, selection: signalRange, signal: inspectSelectedRange(label, signalRange),
    drivers: rows(result.drivers.matches, true), loads: rows(result.loads.matches, false),
    expressions: expressionDriverNodes(result.drivers.matches, nodes),
    statistic: ["Coverage", coverage], recordBudget: result.recordBudget
  });
  inspection.signalRange = { ...signalRange };
  // Escaped vector roots need their Verilog terminator before the selector.
  if (displayName.startsWith("\\")) inspection.signalCopyName = label;
  inspection.signalConnections = result;
  const driverRows = inspection.connections.filter(row => row.pin === "driver");
  const expressionRows = driverRows.filter(row => row.endpoint.origin === "expression");
  if (expressionRows.length && inspection.definitionPresentation) {
    // One expression may feed only part of the selection. Its evaluation
    // width and formula belong to those positions, even on a mixed bus.
    const mixed = result.partial || expressionRows.length !== driverRows.length ||
      segments.some(segment => segment.driverCount !== 1);
    if (mixed && new Set(expressionRows.map(row => row.endpoint.nodeId)).size === 1) {
      const ranges = expressionRows.slice(0, 20).map(row => row.net);
      if (expressionRows.length > ranges.length) ranges.push(`+${expressionRows.length - ranges.length} ranges`);
      const overview = [["Applies to", ranges.join(", ")], ...inspection.definitionPresentation.overview];
      inspection.definitionRows = overview;
      inspection.definitionPresentation = { ...inspection.definitionPresentation, overview };
    }
  }
  inspection.partial = result.partial;
  // A truncated query can lose one of two drivers even when the collector
  // proved a conflict. Only carry that proof into overlapping selections.
  if (result.partial && graph.signalConnections?.conflicts?.some(conflict =>
    conflict.signalId === signalId && conflict.left <= Math.max(signalRange.left, signalRange.right) &&
    conflict.right >= Math.min(signalRange.left, signalRange.right))) inspection.driverConflict = true;
  inspection.diagnostics = [...result.drivers.diagnostics, ...result.loads.diagnostics];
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
  return inspectDefinition({ operatorInfo: expressions.values().next().value });
}

function expressionDriverNodes(matches, nodes) {
  // All slot projections of a match refer to this same logical endpoint.
  return matches.map(match => nodes.get(match.endpoint?.nodeId));
}

function aliasExpressionDriverNodes(graph, endpoints, nodes) {
  const pending = endpoints.map(({ endpoint }) => nodes.get(endpoint.nodeId)), drivers = [], visited = new Set();
  if (!pending.some(node => node?.kind === "assign")) return pending;
  for (let cursor = 0; cursor < pending.length; cursor++) {
    const node = pending[cursor];
    if (!node || visited.has(node.id)) continue;
    visited.add(node.id);
    if (node.kind === "assign") {
      for (const edge of incidentEdges(graph, node.id)) if (edge.target === node.id) pending.push(nodes.get(edge.source));
    } else drivers.push(node);
  }
  return drivers;
}

function appendToGroup(index, key, item) {
  if (!index.has(key)) index.set(key, []);
  index.get(key).push(item);
}

// Validate a link against its origin without computing traversal or inference details.
export function readNodeConnections(graph, node) {
  return { connections: node ? prepareNodeConnections(graph, node).connections : [] };
}

function prepareNodeConnections(graph, node, slotEdges) {
  const nodeById = graphNodeIndex(graph);
  const endpoints = new Map();
  if (node.kind === "cell") {
    for (const lane of node.pinEndpoints || []) appendToGroup(endpoints, lane.rawPin, lane);
  }
  return { nodeById, endpoints, connections: getNodeConnections(graph, node, nodeById, endpoints, slotEdges) };
}

function getNodeConnections(graph, node, nodeById, endpoints, slotEdges) {
  if (node.kind === "hub") return getHubConnections(graph, node, nodeById);

  // Index only the selected node's incident pins. Keep edge order and both
  // directions of a self-loop, including multiple nets on the same pin.
  const inputs = new Map(), outputs = new Map();
  for (const edge of incidentEdges(graph, node.id)) {
    if (edge.source === node.id) appendToGroup(outputs, edge.sourcePin, edge);
    if (edge.target === node.id) appendToGroup(inputs, edge.targetPin, edge);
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

  const source = ["input", "focus-input", "implicit", "constant"].includes(node.kind);
  if (source || ["output", "focus-output"].includes(node.kind)) {
    const netName = node.ref?.name || node.ports?.[0]?.pin || node.label;
    return [inspectPin(node.label, node.label, netName, source ? "output" : "input")];
  }
  return [];
}

function getHubConnections(graph, node, nodes) {
  const groups = new Map();
  for (const edge of incidentEdges(graph, node.id)) {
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
    .values()].filter(Boolean).sort((a, b) => compare(a.name, b.name)) : [];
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

function compare(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function createNodeTarget(node, pin = null, signalRange = undefined) {
  if (!node) return null;
  return {
    kind: "node",
    id: node.id,
    label: pin ? node.label + "." + pin : node.label,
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
