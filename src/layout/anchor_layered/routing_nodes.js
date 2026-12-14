// Only layoutGraph's unobserved, internally placed graph can enter this
// synchronous scope. A frozen caller array may still have dynamic getters.
// The scope releases its reference before the next checkpoint, even on failure.
const active = new WeakMap();

export function withRoutingNodes(graph, route) {
  const parent = active.get(graph);
  active.set(graph, {});
  try {
    return route();
  } finally {
    if (parent) active.set(graph, parent);
    else active.delete(graph);
  }
}

// Install the ordinal lookup only after this invocation's full validation.
// The normal proper-graph cache still stores IDs only, never node records.
export function recordRoutingSlots(graph, slots) {
  const scope = active.get(graph);
  if (!scope) return;
  const nodes = graph.nodes;
  scope.lookup = {
    size: slots.size,
    get(id) {
      const index = slots.get(id);
      return index === undefined ? undefined : nodes[index];
    }
  };
}

export function routingNodeLookup(graph) {
  return active.get(graph)?.lookup;
}
