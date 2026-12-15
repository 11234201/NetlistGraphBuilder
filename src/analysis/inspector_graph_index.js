// Query-local maps never become part of a graph or a Worker payload. Full
// and projected graphs often share names but own different endpoints.
const cached = new WeakMap();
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
  const state = indexes(graph);
  if (!state.byId) {
    const byId = new Map();
    for (const node of state.nodes || empty) byId.set(node.id, node);
    state.byId = byId;
  }
  return state.byId;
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
export function incidentEdges(graph, nodeId) {
  const state = indexes(graph);
  if (!state.incident) {
    const incident = new Map();
    for (const edge of state.edges || empty) {
      append(incident, edge.source, edge);
      if (edge.target !== edge.source) append(incident, edge.target, edge);
    }
    state.incident = incident;
  }
  return members(state.incident, nodeId);
}
