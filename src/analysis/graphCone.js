import { isImmutableSnapshot } from "../foundation/immutable_snapshot.js";
import { incidentEdges } from "./inspector_graph_index.js";

const inspectionAdjacency = new WeakMap();

export function analyzeGraphCone(graph, startNodeId, options = {}) {
  return walkGraphCone(graph, startNodeId, options);
}

// Inspector needs the ordered immediate neighbors and two counts, never a
// projected subgraph. Its unbounded BFS can visit deeper levels in any order.
export function summarizeGraphCone(graph, startNodeIds, direction, nodeById) {
  return walkGraphCone(graph, null, { startNodeIds, direction }, { nodeById, summaryOnly: true });
}

function walkGraphCone(graph, startNodeId, options, { nodeById, roots, indexed, summaryOnly = false } = {}) {
  const direction = options.direction === "fanin" ? "fanin" : "fanout";
  const maxDepth = normalizeBudget(options.maxDepth);
  const nodes = graph?.nodes || [];
  const edges = graph?.edges || [];
  nodeById ??= new Set(nodes.map(node => node.id));
  const requestedStartNodeIds = roots ? [...roots] : normalizeStartNodeIds(
    options.startNodeIds === undefined ? startNodeId : options.startNodeIds,
    nodeById
  );
  const maximumVisibleNodes = normalizeBudget(options.maximumVisibleNodes ?? options.maxNodes);
  const startNodeIds = maximumVisibleNodes === Infinity
    ? requestedStartNodeIds
    : requestedStartNodeIds.slice(0, maximumVisibleNodes);
  const hiddenRootNodeCount = requestedStartNodeIds.length - startNodeIds.length;
  if (startNodeIds.length === 0) {
    if (summaryOnly) return { immediateNodeIds: [], nodeCount: 0, maxDepthReached: 0 };
    return emptyCone(startNodeId, startNodeIds, direction, maxDepth, hiddenRootNodeCount);
  }

  // An omitted seed can also be reached from several visible drivers.
  // Count it once, independently of the number of cut branches.
  const omittedRoots = hiddenRootNodeCount ? new Set(requestedStartNodeIds.slice(startNodeIds.length)) : null;
  const readAdjacent = indexed && (direction === "fanin" ? indexed.incomingEdges : indexed.outgoingEdges);
  const adjacency = readAdjacent || summaryOnly && isImmutableSnapshot(graph) ? null : buildAdjacency(edges, direction, !summaryOnly);
  const depthByNode = new Map(startNodeIds.map((nodeId) => [nodeId, 0]));
  const queue = [...startNodeIds];
  const maximumFrontier = normalizeBudget(options.maximumFrontier);
  const immediateNodeIds = [];
  let layerEnd = queue.length, maxDepthReached = 0;
  let hiddenNodeCount = hiddenRootNodeCount;

  for (let index = 0; index < queue.length; index += 1) {
    // BFS appends the next layer after the current one. Its size is the
    // queue tail beyond layerEnd, even with multiple roots and cycles.
    if (index === layerEnd) {
      maxDepthReached++;
      layerEnd = queue.length;
    }
    if (maxDepthReached >= maxDepth) break;
    const nodeId = queue[index];
    const adjacent = readAdjacent ? readAdjacent(nodeId) :
      adjacency ? adjacency.get(nodeId) : inspectionEdges(graph, nodeId, direction);
    if (!adjacent?.length) continue;
    const ordered = (indexed || summaryOnly && maxDepthReached === 0) && adjacent.length > 1
      ? [...adjacent].sort(compareEdges) : adjacent;
    for (const edge of ordered) {
      const nextNodeId = direction === "fanin" ? edge.source : edge.target;
      if (!nodeById.has(nextNodeId) || depthByNode.has(nextNodeId)) continue;
      if (queue.length >= maximumVisibleNodes || queue.length - layerEnd >= maximumFrontier) {
        if (!omittedRoots?.has(nextNodeId)) hiddenNodeCount += 1;
        continue;
      }
      if (maxDepthReached === 0) immediateNodeIds.push(nextNodeId);
      depthByNode.set(nextNodeId, maxDepthReached + 1);
      queue.push(nextNodeId);
    }
  }

  if (summaryOnly) return { immediateNodeIds, nodeCount: queue.length, maxDepthReached };
  const candidates = indexed ? queue.flatMap(id => indexed.incomingEdges(id)) : edges;
  const includedEdges = candidates.filter((edge) =>
    depthByNode.has(edge.source) && depthByNode.has(edge.target)
  );

  return {
    startNodeId: startNodeIds.length === 1 ? startNodeIds[0] : null,
    startNodeIds,
    direction,
    maxDepth,
    nodeIds: indexed ? queue : nodes.filter((node) => depthByNode.has(node.id)).map((node) => node.id),
    edgeIds: includedEdges.map((edge) => edge.id),
    immediateNodeIds,
    depthByNode,
    maxDepthReached,
    hiddenNodeCount,
    truncated: hiddenNodeCount > 0
  };
}

export function createConeGraph(graph, startNodeId, options = {}) {
  const cone = analyzeGraphCone(graph, startNodeId, options);
  const edgeIds = new Set(cone.edgeIds);
  return {
    ...graph,
    nodes: (graph?.nodes || []).filter((node) => cone.depthByNode.has(node.id)),
    edges: (graph?.edges || []).filter((edge) => edgeIds.has(edge.id)),
    view: {
      mode: cone.direction,
      rootNodeId: startNodeId,
      maxDepth: cone.maxDepth
    }
  };
}

// An indexed caller provides the nodes and incident edges of its current
// scope. Visit internal edges once at their target, then add the output cuts.
function* indexedEdges(indexed, nodeIds) {
  for (const id of nodeIds) {
    yield* indexed.incomingEdges(id);
    for (const edge of indexed.outgoingEdges(id)) if (!nodeIds.has(edge.target)) yield edge;
  }
}

export function analyzeFocusedNeighborhood(graph, startNodeId, options = {}) {
  const faninDepth = normalizeBudget(options.faninDepth ?? 3);
  const fanoutDepth = normalizeBudget(options.fanoutDepth ?? 3);
  const indexed = options.neighborhoodIndex;
  const nodeById = indexed?.nodeById ?? new Set((graph?.nodes || []).map(node => node.id));
  const rootNodeIds = normalizeStartNodeIds(
    options.rootNodeIds === undefined ? startNodeId : options.rootNodeIds,
    nodeById
  );
  const maximumVisibleNodes = normalizeBudget(options.maximumVisibleNodes);
  const { rootNetIds, netSeedNodeIds, netRootDiagnostics, byNet } = resolveNetRoots(
    graph, options.rootNetIds ?? options.rootNetId, nodeById
  );
  const seeds = netSeedNodeIds.length ? normalizeStartNodeIds([...rootNodeIds, ...netSeedNodeIds], nodeById) : rootNodeIds;
  const seedNodeIds = seeds.length > maximumVisibleNodes
    ? prioritizeSeeds(seeds, rootNodeIds, byNet, options.activeRootNodeId, options.rootNetRepresentatives) : seeds;
  const traverse = (direction, maxDepth) => walkGraphCone(graph, seedNodeIds, {
    direction, maxDepth,
    maximumVisibleNodes: options.maximumVisibleNodes,
    maximumFrontier: options.maximumFrontier
  }, { nodeById, roots: seedNodeIds, indexed });
  const fanin = traverse("fanin", faninDepth);
  const fanout = traverse("fanout", fanoutDepth);
  const candidateNodeIds = new Set([
    ...(faninDepth > 0 ? fanin.nodeIds : seedNodeIds),
    ...(fanoutDepth > 0 ? fanout.nodeIds : seedNodeIds)
  ]);
  const candidateDepth = (nodeId) => Math.min(
    fanin.depthByNode.get(nodeId) ?? Infinity,
    fanout.depthByNode.get(nodeId) ?? Infinity
  );
  const orderedCandidateNodeIds = [...candidateNodeIds].sort((left, right) =>
    candidateDepth(left) - candidateDepth(right) || String(left).localeCompare(String(right))
  );
  const seedNodes = new Set(seedNodeIds);
  const prioritizedNodeIds = [
    ...seedNodeIds.filter((id) => candidateNodeIds.has(id)),
    ...orderedCandidateNodeIds.filter((id) => !seedNodes.has(id))
  ];
  const visibleNodeIds = maximumVisibleNodes === Infinity
    ? prioritizedNodeIds
    : prioritizedNodeIds.slice(0, maximumVisibleNodes);
  const nodeIds = new Set(visibleNodeIds);
  const omittedNetEndpoints = seeds.length > maximumVisibleNodes
    ? netSeedNodeIds.reduce((n, id) => n + Number(nodeById.has(id) && !nodeIds.has(id)), 0) : 0;
  const edgeIds = [], cutEdges = [];
  const candidates = indexed ? indexedEdges(indexed, nodeIds) : graph?.edges || [];
  for (const edge of candidates) {
    const sourceVisible = nodeIds.has(edge.source), targetVisible = nodeIds.has(edge.target);
    if (sourceVisible && targetVisible) edgeIds.push(edge.id);
    else if (sourceVisible || targetVisible) cutEdges.push(edge);
  }
  return {
    startNodeId: rootNodeIds.length === 1 ? rootNodeIds[0] : null,
    rootNodeIds,
    rootNetIds,
    netSeedNodeIds,
    faninDepth,
    fanoutDepth,
    nodeIds: indexed ? visibleNodeIds : (graph?.nodes || []).filter((node) => nodeIds.has(node.id)).map((node) => node.id),
    edgeIds,
    cutEdges,
    fanin,
    fanout,
    hiddenEndpointCount: Math.max(
      fanin.hiddenNodeCount || 0,
      fanout.hiddenNodeCount || 0,
      candidateNodeIds.size - visibleNodeIds.length
    ),
    truncated: Boolean(fanin.truncated || fanout.truncated || candidateNodeIds.size !== visibleNodeIds.length),
    netRootDiagnostics,
    omittedNetEndpoints
  };
}

export function createFocusedNeighborhoodGraph(graph, startNodeId, options = {}) {
  const focused = analyzeFocusedNeighborhood(graph, startNodeId, options);
  const nodeIds = new Set(focused.nodeIds);
  const edgeIds = new Set(focused.edgeIds);
  const rootNodeIds = new Set(focused.rootNodeIds);
  const netEndpoints = new Set(focused.netSeedNodeIds);
  const activeRootNodeId = rootNodeIds.has(options.activeRootNodeId) || netEndpoints.has(options.activeRootNodeId)
    ? options.activeRootNodeId
    : focused.rootNodeIds[0] || null;
  const view = {
    mode: "focused",
    rootNodeId: focused.rootNodeIds.length === 1 ? focused.rootNodeIds[0] : null,
    faninDepth: focused.faninDepth,
    fanoutDepth: focused.fanoutDepth
  };
  if (focused.rootNodeIds.length > 1) view.rootNodeIds = [...focused.rootNodeIds];
  if (focused.rootNetIds.length > 0) {
    view.rootNetIds = focused.rootNetIds;
    view.netRootDiagnostics = focused.netRootDiagnostics;
    if (focused.omittedNetEndpoints) view.omittedNetEndpoints = focused.omittedNetEndpoints;
  }
  if (focused.truncated) {
    view.hiddenEndpointCount = focused.hiddenEndpointCount;
    view.truncated = true;
  }
  return {
    ...graph,
    nodes: (graph?.nodes || [])
      .filter((node) => nodeIds.has(node.id))
      .map((node) => rootNodeIds.has(node.id) || netEndpoints.has(node.id)
        ? {
          ...node,
          isFocusedRoot: rootNodeIds.has(node.id),
          isFocusedNetEndpoint: netEndpoints.has(node.id),
          isActiveFocusedRoot: node.id === activeRootNodeId
        }
        : node),
    edges: (graph?.edges || []).filter((edge) => edgeIds.has(edge.id)),
    view,
    focusBoundary: focused.cutEdges
  };
}

// Only immutable summaries share Inspector's incident buckets. Cache the
// requested direction on first visit so a fanin walk reaching the same
// high-fanout driver from many selections filters its outgoing edges once.
function inspectionEdges(graph, nodeId, direction) {
  const incident = incidentEdges(graph, nodeId);
  if (!incident.length) return incident;
  let cached = inspectionAdjacency.get(incident);
  if (!cached) inspectionAdjacency.set(incident, cached = {});
  return cached[direction] ??= incident.filter(edge => (direction === "fanin" ? edge.target : edge.source) === nodeId);
}

function compareEdges(left, right) {
  const leftKey = `${String(left.id ?? "")}\\u0000${String(left.source ?? "")}\\u0000${String(left.target ?? "")}`;
  const rightKey = `${String(right.id ?? "")}\\u0000${String(right.source ?? "")}\\u0000${String(right.target ?? "")}`;
  return leftKey.localeCompare(rightKey);
}

function buildAdjacency(edges, direction, sort = true) {
  const adjacency = new Map();
  for (const edge of edges) {
    const nodeId = direction === "fanin" ? edge.target : edge.source;
    if (!adjacency.has(nodeId)) {
      adjacency.set(nodeId, []);
    }
    adjacency.get(nodeId).push(edge);
  }
  if (sort) for (const edgeList of adjacency.values()) edgeList.sort(compareEdges);
  return adjacency;
}

function emptyCone(startNodeId, startNodeIds, direction, maxDepth, hiddenNodeCount = 0) {
  return {
    startNodeId: startNodeIds.length === 1 ? startNodeIds[0] : startNodeId || null,
    startNodeIds,
    direction,
    maxDepth,
    nodeIds: [],
    edgeIds: [],
    immediateNodeIds: [],
    depthByNode: new Map(),
    maxDepthReached: 0,
    hiddenNodeCount,
    truncated: hiddenNodeCount > 0
  };
}

function normalizeStartNodeIds(value, graphNodeIds) {
  const values = Array.isArray(value) ? value : [value];
  return [...new Set(values.filter((nodeId) => graphNodeIds.has(nodeId)))].sort((left, right) =>
    String(left).localeCompare(String(right))
  );
}

// Preserve explicit roots first. Reserve a real edge for each net before
// spending the remaining budget on additional drivers and then loads.
// Both BFS directions and the final projection consume this same order.
function prioritizeSeeds(seeds, roots, byNet, active, representatives) {
  const priority = new Set();
  if (seeds.includes(active)) priority.add(active);
  for (const id of roots) priority.add(id);
  if (!byNet) return [...priority];
  const drivers = new Set();
  const reserve = entry => {
    if (entry.pair) priority.add(entry.pair.source).add(entry.pair.target);
    else if (entry.nodes.size) priority.add([...entry.nodes].sort()[0]);
    for (const id of entry.drivers) drivers.add(id);
  };
  const preferred = new Set();
  if (typeof active === "string" && active.startsWith("net:")) {
    const net = active.slice(4);
    preferred.add(representatives?.get(net) ?? net);
  }
  if (representatives) {
    for (const root of [...representatives.keys()].sort()) preferred.add(representatives.get(root));
  }
  for (const net of preferred) if (byNet.has(net)) reserve(byNet.get(net));
  for (const [net, entry] of byNet) if (!preferred.has(net)) reserve(entry);
  for (const id of seeds) if (drivers.has(id)) priority.add(id);
  for (const id of seeds) priority.add(id);
  return [...priority];
}

function resolveNetRoots(graph, value, nodeById) {
  const values = Array.isArray(value) ? value : value ? [value] : [];
  const requested = [...new Set(values.filter((net) => typeof net === "string" && net.length > 0))]
    .sort((left, right) => String(left).localeCompare(String(right)));
  if (!requested.length) return { rootNetIds: [], netSeedNodeIds: [], netRootDiagnostics: [] };
  const byNet = new Map(requested.map(net => [net, { nodes: new Set(), drivers: new Set(), loads: new Set() }]));
  for (const edge of graph?.edges || []) {
    const entry = byNet.get(edge.net);
    if (!entry) continue;
    const hasSource = nodeById.has(edge.source), hasTarget = nodeById.has(edge.target);
    if (hasSource) {
      entry.nodes.add(edge.source);
      entry.drivers.add(edge.source);
    }
    if (hasTarget) {
      entry.nodes.add(edge.target);
      entry.loads.add(edge.target);
    }
    if (!hasSource || !hasTarget) continue;
    const pair = entry.pair;
    if (!pair || edge.source < pair.source || (edge.source === pair.source && edge.target < pair.target)) {
      entry.pair = edge;
    }
  }
  const missing = new Set(requested.filter(net => !byNet.get(net).nodes.size));
  const addPin = (net, node, direction) => {
    if (!missing.has(net)) return;
    const entry = byNet.get(net);
    entry.nodes.add(node.id);
    if (direction === "output") entry.drivers.add(node.id);
    if (direction === "input") entry.loads.add(node.id);
  };
  if (missing.size) for (const node of graph?.nodes || []) {
    if (node.pinEndpoints) {
      for (const endpoint of node.pinEndpoints) {
        if (!endpoint.unresolved) addPin(endpoint.name, node,
          node.pinDirections?.[endpoint.pin]?.direction
          || node.pinDirections?.[endpoint.pinDisplayName || endpoint.rawPin]?.direction);
      }
    } else for (const pin of node.ref?.pins || []) {
      addPin(pin.net, node, node.pinDirections?.[pin.pinDisplayName || pin.pin]?.direction);
    }
    if (node.kind === "input") addPin(node.ref?.name, node, "output");
    if (node.kind === "output") addPin(node.ref?.name, node, "input");
  }
  const rootNetIds = requested.filter(net => byNet.get(net).nodes.size);
  const netSeedNodeIds = [...new Set(rootNetIds.flatMap(net => [...byNet.get(net).nodes]))]
    .sort((left, right) => String(left).localeCompare(String(right)));
  const netRootDiagnostics = rootNetIds.map(net => {
    const entry = byNet.get(net);
    const diagnostics = [];
    if (entry.drivers.size === 0) diagnostics.push("missing-driver");
    if (entry.drivers.size > 1) diagnostics.push("multiple-drivers");
    if (entry.loads.size === 0) diagnostics.push("missing-load");
    return { net, driverCount: entry.drivers.size, loadCount: entry.loads.size, diagnostics };
  });
  return { rootNetIds, netSeedNodeIds, netRootDiagnostics, byNet };
}

function normalizeBudget(value) {
  if (value === undefined || value === null || value === Infinity) return Infinity;
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.floor(number)) : Infinity;
}
