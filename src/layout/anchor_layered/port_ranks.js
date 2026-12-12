// The audited clockwise fixed-side distributor. Input WEST ranks run top-to-bottom
// by reversing the clockwise port order; both source-visible rank models are retained.
export function distributePortRanks(ids, forward, model, portsFor, assign) {
  let consumed = 0;
  for (const id of ids) {
    const ports = portsFor(id);
    const increment = model === 'node_relative' ? 1 / (ports.length + 1) : 1;
    let position = forward ? consumed + increment : consumed + ports.length * increment;
    for (const port of ports) { assign(port, position); position += forward ? increment : -increment; }
    consumed += model === 'node_relative' ? 1 : ports.length;
  }
}

export function calculatePortRanks(ids, context, forward, model, prepared) {
  const ranks = new Map();
  const adjacency = forward ? context.outgoing : context.incoming;
  distributePortRanks(ids, forward, model,
    (id) => prepared?.get(id).rankPorts ?? context.nodes.get(id).ports.filter((port) => adjacency.get(port.id).length > 0),
    (port, position) => ranks.set(port.id, position));
  return ranks;
}
