// A chain records an ordered family, not a demand to place its members next to
// one another. Each layer uses only the members it contains.
export function orderChainsByLayer(graph) {
  if (!graph.orderChains?.length) return new Map();
  const hintedIds = new Set(graph.orderChains.flat()), rankById = new Map();
  for (const node of graph.nodes) if (hintedIds.has(node.id)) rankById.set(node.id, node.layer);
  const byLayer = new Map();
  for (const chain of graph.orderChains) {
    const local = new Map();
    for (const id of chain) {
      const rank = rankById.get(id);
      if (!local.has(rank)) local.set(rank, []);
      local.get(rank).push(id);
    }
    for (const [rank, ids] of local) {
      if (ids.length < 2) continue;
      if (!byLayer.has(rank)) byLayer.set(rank, []);
      byLayer.get(rank).push(ids);
    }
  }
  return byLayer;
}

export function applyOrderChains(ids, chains = []) {
  if (!chains.length) return ids;
  const result = [...ids], positions = new Map(ids.map((id, index) => [id, index]));
  for (const chain of chains) {
    const slots = chain.map((id) => positions.get(id)).sort((a, b) => a - b);
    const forwardCost = chain.reduce((cost, id, index) => cost + Math.abs(positions.get(id) - slots[index]), 0);
    const reverseCost = chain.reduce((cost, id, index) => cost + Math.abs(positions.get(id) - slots[slots.length - 1 - index]), 0);
    const ordered = reverseCost < forwardCost ? [...chain].reverse() : chain;
    for (let index = 0; index < slots.length; index++) result[slots[index]] = ordered[index];
  }
  return result;
}

export function orderChainsAreMonotonic(graph, byLayer = orderChainsByLayer(graph)) {
  for (const [rank, chains] of byLayer) {
    const wanted = new Set(chains.flat()), positions = new Map();
    for (const [index, id] of graph.layers[rank].nodeIds.entries()) {
      if (wanted.has(id)) positions.set(id, index);
    }
    for (const chain of chains) {
      const ascending = chain.every((id, index) => index === 0 || positions.get(chain[index - 1]) < positions.get(id));
      const descending = chain.every((id, index) => index === 0 || positions.get(chain[index - 1]) > positions.get(id));
      if (!ascending && !descending) return false;
    }
  }
  return true;
}
