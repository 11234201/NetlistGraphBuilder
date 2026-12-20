// Query-local maps never become part of a graph or a Worker payload. Full
// and projected graphs often share names but own different endpoints.
const cached = new WeakMap();
const nodeIndexes = new WeakMap();
const empty = Object.freeze([]);

function indexes(graph) {
  if (!graph) return {};
  const { nodes, edges } = graph;
  const prior = cached.get(graph);
  if (prior && prior.nodes === nodes && prior.edges === edges &&
      prior.nodeCount === nodes?.length && prior.edgeCount === edges?.length) return prior;
  const value = { nodes, edges, nodeCount: nodes?.length, edgeCount: edges?.length };
  cached.set(graph, value);
  return value;
}

function append(groups, key, item) {
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(item);
}

// Sorting a returned bucket must never reorder another query's evidence.
// Freeze only requested buckets, never the source graph objects.
function members(groups, key) {
  const rows = groups.get(key);
  return rows ? Object.freeze(rows) : empty;
}

export function graphNodeIndex(graph) {
  // Resolving the selected node must still work when a projection's
  // edges are unavailable and the Inspector falls back to logical nets.
  const nodes = graph?.nodes || empty;
  const prior = nodeIndexes.get(graph);
  if (prior?.nodes === nodes && prior.count === nodes.length) return prior.byId;
  const byId = new Map();
  for (const node of nodes) byId.set(node.id, node);
  if (graph) nodeIndexes.set(graph, { nodes, count: nodes.length, byId });
  return byId;
}

export function graphHasExpressions(graph) {
  const state = indexes(graph);
  return state.hasExpressions ??= (state.nodes || empty).some(node => node.operatorInfo?.origin === "expression");
}

export function portCandidates(graph, name) {
  const state = indexes(graph);
  if (!state.ports) {
    const ports = new Map();
    for (const node of state.nodes || empty) {
      if (node.kind === "input" || node.kind === "output") append(ports, node.ref?.parentName || node.ref?.name, node);
    }
    state.ports = ports;
  }
  return members(state.ports, name);
}

// Exact physical membership only. A matching display label, alias or
// overlapping bit range cannot confer membership or editing authority.
export function graphNetEdges(graph, netName) {
  const state = indexes(graph);
  if (!state.byNet) {
    const byNet = new Map();
    for (const edge of state.edges || empty) append(byNet, edge.net, edge);
    state.byNet = byNet;
  }
  return members(state.byNet, netName);
}

export function firstSignalSpan(graph, signalId) {
  const state = indexes(graph);
  if (!state.spans) {
    const spans = new Map();
    for (const edge of state.edges || empty) {
      const span = edge.signalSpan;
      if (span && !spans.has(span.signalId)) spans.set(span.signalId, span);
    }
    state.spans = spans;
  }
  return state.spans.get(signalId);
}

export function hasDriverConflict(graph, netName) {
  const rows = graph?.diagnostics;
  if (!rows?.length) return false;
  const state = indexes(graph);
  if (state.diagnostics !== rows || state.diagnosticCount !== rows.length) {
    const conflicts = new Set();
    for (const row of rows) if (row.code === "net-multiple-drivers" && row.driverCount > 1) conflicts.add(row.net);
    Object.assign(state, { conflicts, diagnostics: rows, diagnosticCount: rows.length });
  }
  return state.conflicts.has(netName);
}

// Build adjacency only when a node, adapter or visible assign needs it.
// Retain the graph order, including parallel edges and each self-loop once.
// Most leaf endpoints own a single edge. Keep the reference inline until
// a second edge arrives or the caller requests a frozen bucket.
function addIncident(groups, id, edge) {
  const current = groups.get(id);
  if (current === undefined) groups.set(id, edge);
  else if (Array.isArray(current)) current.push(edge);
  else groups.set(id, [current, edge]);
}

export function incidentEdges(graph, nodeId) {
  const state = indexes(graph);
  if (!state.incident) {
    const incident = new Map();
    for (const edge of state.edges || empty) {
      const { source, target } = edge;
      addIncident(incident, source, edge);
      if (target !== source) addIncident(incident, target, edge);
    }
    state.incident = incident;
  }
  const bucket = state.incident.get(nodeId);
  if (!bucket) return empty;
  if (Array.isArray(bucket)) return Object.freeze(bucket);
  const single = Object.freeze([bucket]);
  state.incident.set(nodeId, single);
  return single;
}

// Only a selected bus trunk needs all edges carrying its adapter identity.
// Preserve graph order across different adapters on the same logical pin.
export function selectedAdapterEdges(graph, adapterIds) {
  const state = indexes(graph);
  if (!state.adapters) {
    const adapters = new Map();
    let order = 0;
    for (const edge of state.edges || empty) {
      if (edge.busAdapterNodeId) append(adapters, edge.busAdapterNodeId, { order: order++, edge });
    }
    state.adapters = adapters;
  }
  const result = [];
  for (const id of adapterIds) {
    for (const entry of state.adapters.get(id) || empty) result.push(entry);
  }
  if (adapterIds.size > 1) result.sort((a, b) => a.order - b.order);
  return result.map(entry => entry.edge);
}
