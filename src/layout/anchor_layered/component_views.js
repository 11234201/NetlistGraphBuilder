import { IdMap } from './id_map.js';
import { checkCancelled, compareIds, freezeRecord } from './protocol.js';
import { validateP0 } from './validate_p0.js';
import { jsonDigest } from './json_digest.js';

// Partition a validated, frozen P0 snapshot once, before any async yield.
// Node, port, edge and lineage records are already canonical and immutable.
export function componentInputs(canonical, members) {
  const owners = new IdMap();
  const groups = members.map(ids => {
    const group = { nodes: [], edges: [], selfLoops: [], orderChains: [] };
    for (const id of ids) owners.set(id, group);
    return group;
  });
  for (const node of canonical.nodes) owners.get(node.id).nodes.push(node);
  for (const edge of canonical.edges) owners.get(edge.sourceNodeId).edges.push(edge);
  for (const edge of canonical.selfLoops) owners.get(edge.sourceNodeId).selfLoops.push(edge);
  for (const chain of canonical.orderChains ?? []) {
    const local = new Map();
    for (const id of chain) {
      const group = owners.get(id);
      if (!local.has(group)) local.set(group, []);
      local.get(group).push(id);
    }
    for (const [group, ids] of local) if (ids.length > 1) group.orderChains.push(ids);
  }
  return groups;
}

// Physical net IDs can span disconnected components. Interleave both sorted
// streams to reproduce the original pre-split order of each local edge list.
function localNets(edges, loops) {
  const byNet = new IdMap(), nets = [];
  let i = 0, j = 0;
  while (i < edges.length || j < loops.length) {
    const edge = j === loops.length || (i < edges.length && edges[i].id < loops[j].id)
      ? edges[i++] : loops[j++];
    const id = edge.physicalNetId;
    let edgeIds = byNet.get(id);
    if (!edgeIds) {
      edgeIds = [];
      byNet.set(id, edgeIds);
      nets.push({ id, edgeIds });
    }
    edgeIds.push(edge.id);
  }
  return nets.sort((a, b) => compareIds(a.id, b.id));
}

// Called synchronously on the untouched partition of a frozen P0 graph.
// With D edges outside this component, at least G - D of the G physical
// nets occur here. Only use the complement if its table is strictly smaller.
function firstNets(group, { inputs, physicalNets, edgeCount }) {
  const outside = edgeCount - group.edges.length - group.selfLoops.length;
  if (inputs[0] !== group || 2 * outside >= physicalNets.length) return;
  if (outside === 0) return physicalNets;

  const excluded = new IdMap();
  for (let i = 1; i < inputs.length && excluded.size < outside; i++) {
    const other = inputs[i];
    for (const edge of other.edges) excluded.set(edge.id, true);
    for (const edge of other.selfLoops) excluded.set(edge.id, true);
  }
  // P0 assigned unique edge IDs before splitting off loops. Subtraction
  // preserves both canonical orders and copies only the split memberships.
  const nets = [];
  for (const net of physicalNets) {
    const ids = net.edgeIds;
    let start = 0;
    while (start < ids.length && !excluded.has(ids[start])) start++;
    if (start === ids.length) {
      nets.push(net);
      continue;
    }
    let edgeIds = start ? ids.slice(0, start) : undefined;
    for (let i = start + 1; i < ids.length; i++) {
      if (!excluded.has(ids[i])) (edgeIds ??= []).push(ids[i]);
    }
    if (edgeIds) nets.push({ id: net.id, edgeIds });
  }
  return nets;
}

export function componentView(group, { contractVersion, options }, signal, first) {
  checkCancelled(signal);
  const { nodes, edges, selfLoops, orderChains } = group;
  // Slicing can change the first ID of a chain.
  orderChains.sort((a, b) => compareIds(a[0], b[0]));
  const shared = first ? firstNets(group, first) : undefined;
  const record = { contractVersion, nodes, edges, selfLoops,
    ...(orderChains.length ? { orderChains } : {}), physicalNets: shared ?? localNets(edges, selfLoops), options };
  validateP0(record);
  return freezeRecord({ ...record, phase: 'p0', inputDigest: jsonDigest(record), phaseData: {} });
}
