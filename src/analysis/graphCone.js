import { isImmutableSnapshot } from "../foundation/immutable_snapshot.js";

const inspectionAdjacency = new WeakMap();

export function analyzeGraphCone(graph, startNodeId, options = {}) {
  return walkGraphCone(graph, startNodeId, options);
}

// Inspector needs the ordered immediate neighbors and two counts, never a
// projected subgraph. Its unbounded BFS can visit deeper levels in any order.
export function summarizeGraphCone(graph, startNodeIds, direction, nodeById) {
  const nodes = nodeById ?? new Set((graph?.nodes || []).map(node => node.id));
  return walkGraphCone(graph, null, { startNodeIds, direction }, nodes);
}

function walkGraphCone(graph, startNodeId, options, summaryNodes) {
  const direction = options.direction === "fanin" ? "fanin" : "fanout";
  const maxDepth = normalizeMaxDepth(options.maxDepth);
  const nodes = graph?.nodes || [];
  const edges = graph?.edges || [];
  const graphNodeIds = summaryNodes || new Set(nodes.map((node) => node.id));
  const requestedStartNodeIds = normalizeStartNodeIds(
    options.startNodeIds === undefined ? startNodeId : options.startNodeIds,
    graphNodeIds
  );
  const maximumVisibleNodes = normalizeBudget(options.maximumVisibleNodes ?? options.maxNodes);
  const startNodeIds = maximumVisibleNodes === Infinity
    ? requestedStartNodeIds
    : requestedStartNodeIds.slice(0, maximumVisibleNodes);
  const hiddenRootNodeCount = requestedStartNodeIds.length - startNodeIds.length;
  if (startNodeIds.length === 0) {
    if (summaryNodes) return { immediateNodeIds: [], nodeCount: 0, maxDepthReached: 0 };
    return emptyCone(startNodeId, startNodeIds, direction, maxDepth, hiddenRootNodeCount);
  }

  const adjacency = summaryNodes ? inspectionEdges(graph, direction) : buildAdjacency(edges, direction);
  const depthByNode = new Map(startNodeIds.map((nodeId) => [nodeId, 0]));
  const queue = [...startNodeIds];
  const maximumFrontier = normalizeBudget(options.maximumFrontier);
  const frontierByDepth = new Map();
  let hiddenNodeCount = hiddenRootNodeCount;

  for (let index = 0; index < queue.length; index += 1) {
    const nodeId = queue[index];
    const depth = depthByNode.get(nodeId);
    if (depth >= maxDepth) {
      continue;
    }
    const adjacent = adjacency.get(nodeId);
    if (!adjacent) continue;
    const ordered = summaryNodes && depth === 0 && adjacent.length > 1 ? [...adjacent].sort(compareEdges) : adjacent;
    for (const edge of ordered) {
      const nextNodeId = direction === "fanin" ? edge.source : edge.target;
      if (!graphNodeIds.has(nextNodeId) || depthByNode.has(nextNodeId)) {
        continue;
      }
      const nextDepth = depth + 1;
      if (maximumVisibleNodes !== Infinity && depthByNode.size >= maximumVisibleNodes) {
        hiddenNodeCount += 1;
        continue;
      }
      const frontierCount = frontierByDepth.get(nextDepth) || 0;
      if (maximumFrontier !== Infinity && frontierCount >= maximumFrontier) {
        hiddenNodeCount += 1;
        continue;
      }
      depthByNode.set(nextNodeId, depth + 1);
      frontierByDepth.set(nextDepth, frontierCount + 1);
      queue.push(nextNodeId);
    }
  }

  const immediateNodeIds = queue.filter((nodeId) => depthByNode.get(nodeId) === 1);
  if (summaryNodes) return { immediateNodeIds, nodeCount: queue.length, maxDepthReached: depthByNode.get(queue.at(-1)) };
  const includedNodeIds = new Set(depthByNode.keys());
  const includedEdges = edges.filter((edge) =>
    includedNodeIds.has(edge.source) && includedNodeIds.has(edge.target)
  );

  return {
    startNodeId: startNodeIds.length === 1 ? startNodeIds[0] : null,
    startNodeIds,
    direction,
    maxDepth,
    nodeIds: nodes.filter((node) => includedNodeIds.has(node.id)).map((node) => node.id),
    edgeIds: includedEdges.map((edge) => edge.id),
    immediateNodeIds,
    depthByNode,
    // Breadth-first discovery appends in nondecreasing depth order. Spreading
    // a large cone into Math.max would exceed the engine's argument limit.
    maxDepthReached: depthByNode.get(queue.at(-1)),
    hiddenNodeCount,
    truncated: hiddenNodeCount > 0
  };
}

export function createConeGraph(graph, startNodeId, options = {}) {
  const cone = analyzeGraphCone(graph, startNodeId, options);
  const nodeIds = new Set(cone.nodeIds);
  const edgeIds = new Set(cone.edgeIds);
  return {
    ...graph,
    nodes: (graph?.nodes || []).filter((node) => nodeIds.has(node.id)),
    edges: (graph?.edges || []).filter((edge) => edgeIds.has(edge.id)),
    view: {
      mode: cone.direction,
      rootNodeId: startNodeId,
      maxDepth: cone.maxDepth
    }
  };
}

export function analyzeFocusedNeighborhood(graph, startNodeId, options = {}) {
  const faninDepth = normalizeMaxDepth(options.faninDepth ?? 3);
  const fanoutDepth = normalizeMaxDepth(options.fanoutDepth ?? 3);
  const rootNodeIds = normalizeStartNodeIds(
    options.rootNodeIds === undefined ? startNodeId : options.rootNodeIds,
    new Set((graph?.nodes || []).map((node) => node.id))
  );
  const { rootNetIds, netSeedNodeIds, pinOnlyDirections } = resolveNetRoots(graph, options.rootNetIds ?? options.rootNetId);
  const seedNodeIds = normalizeStartNodeIds([...rootNodeIds, ...netSeedNodeIds], new Set((graph?.nodes || []).map((node) => node.id)));
  const fanin = analyzeGraphCone(graph, seedNodeIds, {
    direction: "fanin",
    maxDepth: faninDepth,
    maximumVisibleNodes: options.maximumVisibleNodes,
    maximumFrontier: options.maximumFrontier
  });
  const fanout = analyzeGraphCone(graph, seedNodeIds, {
    direction: "fanout",
    maxDepth: fanoutDepth,
    maximumVisibleNodes: options.maximumVisibleNodes,
    maximumFrontier: options.maximumFrontier
  });
  const candidateNodeIds = new Set([
    ...(faninDepth > 0 ? fanin.nodeIds : seedNodeIds),
    ...(fanoutDepth > 0 ? fanout.nodeIds : seedNodeIds)
  ]);
  const maximumVisibleNodes = normalizeBudget(options.maximumVisibleNodes);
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
  const includedEdges = (graph?.edges || []).filter((edge) =>
    nodeIds.has(edge.source) && nodeIds.has(edge.target)
  );
  const cutEdges = (graph?.edges || []).filter((edge) =>
    nodeIds.has(edge.source) !== nodeIds.has(edge.target)
  );
  return {
    startNodeId: rootNodeIds.length === 1 ? rootNodeIds[0] : null,
    rootNodeIds,
    rootNetIds,
    netSeedNodeIds,
    faninDepth,
    fanoutDepth,
    nodeIds: (graph?.nodes || []).filter((node) => nodeIds.has(node.id)).map((node) => node.id),
    edgeIds: includedEdges.map((edge) => edge.id),
    cutEdges,
    fanin,
    fanout,
    hiddenEndpointCount: Math.max(
      fanin.hiddenNodeCount || 0,
      fanout.hiddenNodeCount || 0,
      candidateNodeIds.size - visibleNodeIds.length
    ),
    truncated: Boolean(fanin.truncated || fanout.truncated || candidateNodeIds.size !== visibleNodeIds.length),
    netRootDiagnostics: diagnoseNetRoots(graph, rootNetIds, pinOnlyDirections)
  };
}

export function createFocusedNeighborhoodGraph(graph, startNodeId, options = {}) {
  const focused = analyzeFocusedNeighborhood(graph, startNodeId, options);
  const nodeIds = new Set(focused.nodeIds);
  const edgeIds = new Set(focused.edgeIds);
  const rootNodeIds = new Set([...focused.rootNodeIds, ...focused.netSeedNodeIds]);
  const activeRootNodeId = rootNodeIds.has(options.activeRootNodeId)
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
  }
  if (focused.truncated) {
    view.hiddenEndpointCount = focused.hiddenEndpointCount;
    view.truncated = true;
  }
  return {
    ...graph,
    nodes: (graph?.nodes || [])
      .filter((node) => nodeIds.has(node.id))
      .map((node) => rootNodeIds.has(node.id)
        ? {
          ...node,
          isFocusedRoot: focused.rootNodeIds.includes(node.id),
          isFocusedNetEndpoint: focused.netSeedNodeIds.includes(node.id),
          isActiveFocusedRoot: node.id === activeRootNodeId
        }
        : node),
    edges: (graph?.edges || []).filter((edge) => edgeIds.has(edge.id)),
    view,
    focusBoundary: focused.cutEdges
  };
}

function inspectionEdges(graph, direction) {
  if (!isImmutableSnapshot(graph)) return buildAdjacency(graph?.edges || [], direction, false);
  let cached = inspectionAdjacency.get(graph);
  if (!cached) inspectionAdjacency.set(graph, cached = {});
  return cached[direction] ??= buildAdjacency(graph.edges || [], direction, false);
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

function normalizeMaxDepth(value) {
  if (value === undefined || value === null || value === Infinity) {
    return Infinity;
  }
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.floor(number)) : Infinity;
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

function resolveNetRoots(graph, value) {
  const values = Array.isArray(value) ? value : value ? [value] : [];
  const requested = [...new Set(values.filter((net) => typeof net === "string" && net.length > 0))]
    .sort((left, right) => String(left).localeCompare(String(right)));
  const seeds = new Map(requested.map((net) => [net, new Set()]));
  const routed = new Set();
  for (const edge of graph?.edges || []) {
    if (!seeds.has(edge.net)) continue;
    seeds.get(edge.net).add(edge.source).add(edge.target);
    routed.add(edge.net);
  }
  const missing = new Set(requested.filter((net) => !routed.has(net)));
  const pinOnlyDirections = new Map();
  const addPin = (net, node, direction) => {
    if (!missing.has(net)) return;
    seeds.get(net).add(node.id);
    if (!pinOnlyDirections.has(net)) pinOnlyDirections.set(net, { drivers: new Set(), loads: new Set() });
    if (direction === "output") pinOnlyDirections.get(net).drivers.add(node.id);
    if (direction === "input") pinOnlyDirections.get(net).loads.add(node.id);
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
  const rootNetIds = requested.filter((net) => seeds.get(net).size > 0);
  const netSeedNodeIds = [...new Set(rootNetIds.flatMap((net) => [...seeds.get(net)]))]
    .sort((left, right) => String(left).localeCompare(String(right)));
  return { rootNetIds, netSeedNodeIds, pinOnlyDirections };
}

function diagnoseNetRoots(graph, rootNetIds, pinOnlyDirections = new Map()) {
  const roots = new Set(rootNetIds);
  const byNet = new Map();
  for (const edge of graph?.edges || []) {
    if (!roots.has(edge.net)) continue;
    if (!byNet.has(edge.net)) byNet.set(edge.net, { drivers: new Set(), loads: new Set() });
    const entry = byNet.get(edge.net);
    entry.drivers.add(edge.source);
    entry.loads.add(edge.target);
  }
  return rootNetIds.map((net) => {
    const entry = byNet.get(net) || pinOnlyDirections.get(net) || { drivers: new Set(), loads: new Set() };
    const diagnostics = [];
    if (entry.drivers.size === 0) diagnostics.push("missing-driver");
    if (entry.drivers.size > 1) diagnostics.push("multiple-drivers");
    if (entry.loads.size === 0) diagnostics.push("missing-load");
    return { net, driverCount: entry.drivers.size, loadCount: entry.loads.size, diagnostics };
  });
}

function normalizeBudget(value) {
  if (value === undefined || value === null || value === Infinity) return Infinity;
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.floor(number)) : Infinity;
}
