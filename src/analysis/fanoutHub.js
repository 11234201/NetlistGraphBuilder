export function simplifyFanoutWithHubs(graph, options = {}) {
  const threshold = Math.max(2, options.threshold || 8);
  const inputThreshold = Math.max(2, options.inputThreshold || threshold);
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  const edgesBySourceAndNet = new Map();
  for (const edge of graph.edges) {
    const key = `${edge.source}\u0000${edge.routingNet ?? edge.net}`;
    if (!edgesBySourceAndNet.has(key)) edgesBySourceAndNet.set(key, []);
    edgesBySourceAndNet.get(key).push(edge);
  }
  const hubGroups = [...edgesBySourceAndNet.values()].filter((edges) => {
    const source = nodeById.get(edges[0]?.source);
    const groupThreshold = isExternalSource(source) ? inputThreshold : threshold;
    return edges.length >= groupThreshold;
  }).map((edges) => [...edges].sort(compareEdges))
    .sort((left, right) => compareEdges(left[0], right[0]));
  if (hubGroups.length === 0) return graph;

  const replacedEdgeIds = new Set(hubGroups.flatMap((edges) => edges.map((edge) => edge.id)));
  const nodes = [...graph.nodes];
  const edges = graph.edges.filter((edge) => !replacedEdgeIds.has(edge.id));
  for (const [index, fanoutEdges] of hubGroups.entries()) {
    const first = fanoutEdges[0];
    const hubId = `hub:${safeId(first.net)}:${index}`;
    const occurrencePath = nodeById.get(first.source)?.ref?.occurrencePath;
    nodes.push({
      id: hubId,
      kind: "hub",
      label: first.label || first.net,
      title: "FANOUT",
      ref: { name: first.net, fanout: fanoutEdges.length,
        localId: `fanout:${JSON.stringify([first.source, first.routingNet ?? first.net])}`,
        ...(occurrencePath?.length ? { occurrencePath: [...occurrencePath] } : {}) }
    });
    edges.push({
      ...first,
      id: `${first.id}:hub-in`,
      target: hubId,
      targetPin: "H",
      showLabel: isExternalSource(nodeById.get(first.source)) ? false : first.showLabel
    });
    for (const edge of fanoutEdges) {
      edges.push({
        ...edge,
        id: `${edge.id}:hub-out`,
        source: hubId,
        sourcePin: "H",
        showLabel: false
      });
    }
  }
  return { ...graph, nodes, edges, fanoutHubCount: hubGroups.length };
}

function isExternalSource(node) {
  return node?.kind === "input" || node?.kind === "focus-input" ||
    node?.kind === "implicit" || node?.kind === "constant";
}

function safeId(value) {
  return String(value).replace(/[^A-Za-z0-9_.:-]+/g, "_");
}

function compareEdges(left, right) {
  return String(left.source).localeCompare(String(right.source)) ||
    String(left.net).localeCompare(String(right.net)) ||
    String(left.target).localeCompare(String(right.target)) ||
    String(left.targetPin || "").localeCompare(String(right.targetPin || "")) ||
    String(left.id).localeCompare(String(right.id));
}
