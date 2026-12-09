import { getNetGroupKey } from "../../layout/layoutTopology.js";

// Equal literals are stored as one logical constant node. After assign folding,
// independent named nets still need separate physical output anchors. Replicate
// only the display driver; retain edge identities and the original ObjectRef.
export function projectConstantDrivers(graph) {
  const constants = new Map(graph.nodes.filter(node => node.kind === "constant").map(node => [node.id, node]));
  if (!constants.size) return graph;
  const groups = new Map();
  for (const edge of graph.edges) {
    if (!constants.has(edge.source)) continue;
    if (!groups.has(edge.source)) groups.set(edge.source, new Map());
    const byNet = groups.get(edge.source), key = getNetGroupKey(edge);
    if (!byNet.has(key)) byNet.set(key, []);
    byNet.get(key).push(edge);
  }
  const replicas = [], replacements = new Map(), usedIds = new Set(graph.nodes.map(node => node.id));
  for (const [sourceId, byNet] of [...groups].sort(([a], [b]) => compare(a, b))) {
    if (byNet.size < 2) continue;
    const source = constants.get(sourceId);
    const directKey = getNetGroupKey({ source: sourceId, net: source.ref?.name });
    const keys = [...byNet.keys()].sort(compare);
    const retainedKey = byNet.has(directKey) ? directKey : keys[0];
    for (const key of keys) {
      if (key === retainedKey) continue;
      const baseId = `constant-driver:${JSON.stringify([sourceId, key])}`;
      let id = baseId, suffix = 0;
      while (usedIds.has(id)) id = `${baseId}:${++suffix}`;
      usedIds.add(id);
      replicas.push({ ...source, id, logicalNodeIds: source.logicalNodeIds || [sourceId] });
      for (const edge of byNet.get(key)) replacements.set(edge, { ...edge, source: id });
    }
  }
  return replicas.length ? { ...graph, nodes: [...graph.nodes, ...replicas],
    edges: graph.edges.map(edge => replacements.get(edge) || edge) } : graph;
}

function compare(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
