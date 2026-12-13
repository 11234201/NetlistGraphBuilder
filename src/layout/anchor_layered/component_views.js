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

export function componentView(group, { contractVersion, options }, signal) {
  checkCancelled(signal);
  const { nodes, edges, selfLoops, orderChains } = group;
  // Slicing can change the first ID of a chain.
  orderChains.sort((a, b) => compareIds(a[0], b[0]));
  const record = { contractVersion, nodes, edges, selfLoops,
    ...(orderChains.length ? { orderChains } : {}), physicalNets: localNets(edges, selfLoops), options };
  validateP0(record);
  return freezeRecord({ ...record, phase: 'p0', inputDigest: jsonDigest(record), phaseData: {} });
}
