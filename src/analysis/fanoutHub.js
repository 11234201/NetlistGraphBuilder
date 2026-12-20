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
  const hubGroups = [];
  const directRoutes = new Map();
  for (const edges of edgesBySourceAndNet.values()) {
    if (edges.length < 2) continue;
    const source = nodeById.get(edges[0]?.source);
    const groupThreshold = isExternalSource(source) ? inputThreshold : threshold;
    // A routing group can contain several physical outputs of one cell.
    // Never let the first branch stand in for a different driving terminal.
    const byPin = new Map();
    for (const edge of edges) {
      if (!byPin.has(edge.sourcePin)) byPin.set(edge.sourcePin, []);
      byPin.get(edge.sourcePin).push(edge);
    }
    for (const branches of byPin.values()) {
      // A physical tree is rooted at one driver. Otherwise the shortest
      // path from a load may discard the other driver's entire lead.
      const first = branches[0];
      const driverRoute = byPin.size > 1
        ? "driver " + JSON.stringify([first.routingNet ?? first.net, first.sourcePin]) : null;
      if (options.enabled !== false && branches.length >= groupThreshold) {
        hubGroups.push({ edges: branches.sort(compareEdges), driverRoute });
      } else if (driverRoute) {
        for (const edge of branches) directRoutes.set(edge, driverRoute);
      }
    }
  }
  hubGroups.sort((a, b) => compareEdges(a.edges[0], b.edges[0]));
  if (hubGroups.length === 0 && !directRoutes.size) return graph;

  const replacedEdgeIds = new Set(hubGroups.flatMap(({ edges }) => edges.map((edge) => edge.id)));
  const nodes = [...graph.nodes];
  const edges = [];
  for (const edge of graph.edges) {
    if (replacedEdgeIds.has(edge.id)) continue;
    const routingNet = directRoutes.get(edge);
    edges.push(routingNet ? { ...edge, routingNet } : edge);
  }
  for (const [index, { edges: fanoutEdges, driverRoute }] of hubGroups.entries()) {
    const first = fanoutEdges[0];
    const identity = [first.source, first.routingNet ?? first.net];
    if (driverRoute) identity.push(first.sourcePin);
    const hubId = `hub:${safeId(first.net)}:${index}`;
    const occurrencePath = nodeById.get(first.source)?.ref?.occurrencePath;
    nodes.push({
      id: hubId,
      kind: "hub",
      label: first.label || first.net,
      title: "FANOUT",
      ref: { name: first.net, fanout: fanoutEdges.length,
        localId: `fanout:${JSON.stringify(identity)}`,
        ...(occurrencePath?.length ? { occurrencePath: [...occurrencePath] } : {}) }
    });
    edges.push({
      ...first,
      ...(driverRoute && { routingNet: driverRoute }),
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
    String(left.sourcePin ?? "").localeCompare(String(right.sourcePin ?? "")) ||
    String(left.target).localeCompare(String(right.target)) ||
    String(left.targetPin || "").localeCompare(String(right.targetPin || "")) ||
    String(left.id).localeCompare(String(right.id));
}
