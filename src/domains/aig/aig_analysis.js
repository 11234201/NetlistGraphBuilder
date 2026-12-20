// Levels already encode the longest arrival at each gate. Starting at the
// deepest outputs, only inputs reaching the target level without slack can
// belong to a critical path. A shorter edge between two critical nodes is not
// necessarily critical. Keep model order in both returned lists.
function criticalPath(model, incoming, depth) {
  const byId = new Map();
  const pending = [];
  for (const node of model.nodes) {
    byId.set(node.id, node);
    if (node.kind === "po" && node.level === depth) pending.push(node);
  }
  const nodes = new Set(pending);
  const edges = new Set();
  while (pending.length) {
    const target = pending.pop();
    const level = target.level - Number(target.kind === "and");
    for (const edge of incoming[target.id]) {
      const source = byId.get(edge.source);
      if (source.level !== level) continue;
      edges.add(edge);
      if (!nodes.has(source)) {
        nodes.add(source);
        pending.push(source);
      }
    }
  }
  return { criticalNodes: model.nodes.filter(node => nodes.has(node)).map(node => node.id),
    criticalEdges: model.edges.filter(edge => edges.has(edge)).map(edge => edge.id) };
}

export function analyzeAig(model, whole) {
  const incoming = Object.fromEntries(model.nodes.map(node => [node.id, []]));
  const outgoing = Object.fromEntries(model.nodes.map(node => [node.id, []]));
  const counts = { pi: 0, and: 0, po: 0, constant: 0, edges: model.edges.length, invertedEdges: 0 };
  let depth = 0;
  for (const node of model.nodes) {
    counts[node.kind] = (counts[node.kind] || 0) + 1;
    if (node.kind === "po") depth = Math.max(depth, node.level);
  }
  for (const edge of model.edges) {
    incoming[edge.target].push(edge);
    outgoing[edge.source].push(edge.id);
    if (edge.inverted) counts.invertedEdges++;
  }
  // A cut changes visible connections, never criticality or source fanout.
  const critical = whole ? {
    criticalNodes: model.nodes.filter(node => whole.query.criticalNodes.has(node.id)).map(node => node.id),
    criticalEdges: model.edges.filter(edge => whole.query.criticalEdges.has(edge.id)).map(edge => edge.id)
  } : criticalPath(model, incoming, depth);
  for (const node of model.nodes) {
    const refs = incoming[node.id];
    for (let i = 0; i < refs.length; i++) refs[i] = refs[i].id;
  }
  const fanout = whole?.fanout ?? Object.fromEntries(model.nodes.map(node => [node.id, outgoing[node.id].length]));
  return { depth, fanout, ...critical, incoming, outgoing, counts };
}
