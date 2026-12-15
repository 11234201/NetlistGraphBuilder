export function normalizeGraphAliases(graph, options = {}) {
  if (options.showAliases !== false) {
    return graph;
  }

  const assignNodes = new Map(
    (graph?.nodes || []).filter((node) => node.kind === "assign").map((node) => [node.id, node])
  );
  if (assignNodes.size === 0) {
    return graph;
  }

  const incomingByTarget = new Map();
  for (const edge of graph.edges || []) {
    if (!assignNodes.has(edge.target)) continue;
    const first = incomingByTarget.get(edge.target);
    if (!first || edge.source < first.source || (edge.source === first.source && edge.sourcePin < first.sourcePin)) {
      incomingByTarget.set(edge.target, edge);
    }
  }

  const { foldable, cycleCount, cycleNodes, example } = classifyAliases(assignNodes, incomingByTarget);
  const retained = assignNodes.size - foldable.size;
  const diagnostics = cycleCount ? [...(graph.diagnostics || []), {
    code: "alias-cycle", severity: "warning", operation: "netlist.connections.resolve",
    message: `Kept ${cycleCount} circular assign chain(s) visible (${cycleNodes} assignments in cycles).`,
    reason: "circular-assign-chain", cycleCount, cycleNodes,
    net: example.ref?.lhs || example.label, span: example.ref?.span
  }] : graph.diagnostics;
  // Old archives refer to the unprojected graph when any alias was unresolved.
  if (retained && (!cycleCount || !foldable.size || options.preserveLegacyProjection)) {
    return { ...graph, aliases: [], aliasNormalizationSkipped: true, ...(cycleCount && { diagnostics }) };
  }
  const { sources, collapsedAliasParents } = aliasSources(graph.edges || [], foldable, incomingByTarget);
  const edges = [];
  for (const edge of graph.edges || []) {
    if (foldable.has(edge.target)) continue;
    if (!foldable.has(edge.source)) { edges.push(edge); continue; }
    edges.push({ ...edge, id: `alias:${edge.id}`, ...sources.get(edge.source) });
  }

  return {
    ...graph,
    nodes: graph.nodes.filter((node) => !foldable.has(node.id)),
    edges,
    aliases: [...assignNodes.values()].filter(node => foldable.has(node.id)).flatMap(readAliasPairs),
    ...(collapsedAliasParents && { collapsedAliasParents }),
    ...(cycleCount && { diagnostics })
  };
}

// Alias names are signal identities; equal literal values are not aliases.
// Structural constant nodes also distinguish literal-looking escaped names.
export function createGraphAliasIndex(graph, { foldedOnly = false } = {}) {
  const constants = new Set((graph?.nodes || [])
    .filter((node) => node.kind === "constant").map((node) => node.ref?.name));
  const neighbors = new Map();
  const link = (lhs, rhs) => {
    if (typeof lhs !== "string" || typeof rhs !== "string") return;
    if (constants.has(lhs) || constants.has(rhs)) return;
    if (!neighbors.has(lhs)) neighbors.set(lhs, []);
    if (!neighbors.has(rhs)) neighbors.set(rhs, []);
    neighbors.get(lhs).push(rhs);
    neighbors.get(rhs).push(lhs);
  };
  for (const alias of graph?.aliases || []) link(alias.lhs, alias.rhs);
  if (foldedOnly) return neighbors;
  for (const node of graph?.nodes || []) {
    if (node.kind !== "assign") continue;
    for (const { lhs, rhs } of readAliasPairs(node)) link(lhs, rhs);
  }
  return neighbors;
}

export function readAliasPairs(node) {
  if (node.assignConnections === undefined) {
    return [{ nodeId: node.id, lhs: node.ref?.lhs, rhs: node.ref?.rhs }];
  }
  return node.assignConnections.filter(({ lhs, rhs, unresolved }) => !unresolved && lhs && rhs && !lhs.unresolved && !rhs.unresolved)
    .map(({ lhs, rhs, position, lhsRange, rhsRange, equivalent, sourcePosition, sourceWidth, discardedPrefix, extension }) => ({
      nodeId: node.id, lhs: lhs.name, rhs: rhs.name,
      ...(position !== undefined && { assignmentId: node.sourceAssignId, position, sourcePosition, sourceWidth, discardedPrefix }),
      ...(lhsRange && rhsRange && { lhsRange, rhsRange }),
      ...(equivalent === false && { equivalent }),
      ...(extension && { extension })
    }));
}

export function expandGraphAliases(names, neighbors) {
  const resolved = new Set(names);
  const queue = [...resolved];
  for (let index = 0; index < queue.length; index += 1) {
    for (const name of neighbors.get(queue[index]) || []) {
      if (resolved.has(name)) continue;
      resolved.add(name);
      queue.push(name);
    }
  }
  return resolved;
}

// Each assign lane has one selected predecessor. Visit each lane once, stopping
// at any real driver (including a register or gate with external feedback).
// A chain feeding from a cycle stays visible, but is not part of the cycle.
function classifyAliases(assignNodes, incomingByTarget) {
  const foldable = new Map(), retained = new Set(), path = new Map();
  let cycleCount = 0, cycleNodes = 0, example;
  for (const id of assignNodes.keys()) {
    if (foldable.has(id) || retained.has(id)) continue;
    let current = id;
    while (assignNodes.has(current) && !foldable.has(current) && !retained.has(current)) {
      if (path.has(current)) {
        cycleCount++;
        cycleNodes += path.size - path.get(current);
        const first = path.get(current);
        for (const [member, index] of path) {
          if (index >= first && (!example || member < example.id)) example = assignNodes.get(member);
        }
        break;
      }
      path.set(current, path.size);
      const incoming = incomingByTarget.get(current);
      if (!incoming) break;
      current = incoming.source;
    }
    if (assignNodes.has(current) && !foldable.has(current)) {
      for (const member of path.keys()) retained.add(member);
    } else {
      let driver = foldable.get(current);
      for (const member of [...path.keys()].reverse()) {
        const incoming = incomingByTarget.get(member);
        driver = driver ? { ...driver, depth: driver.depth + 1 }
          : { source: current, sourcePin: incoming.sourcePin, depth: 1 };
        foldable.set(member, driver);
      }
    }
    path.clear();
  }
  return { foldable, cycleCount, cycleNodes, example };
}

// A load at every step of a chain would copy 1 + 2 + ... + n IDs. Keep
// ordinary paths inline, but share a flat parent table when those paths
// would contain more entries than the entire set of folded lanes.
function aliasSources(edges, foldable, incomingByTarget) {
  const sources = new Map();
  let total = 0;
  for (const edge of edges) {
    if (foldable.has(edge.target) || !foldable.has(edge.source) || sources.has(edge.source)) continue;
    const { source, sourcePin, depth } = foldable.get(edge.source);
    sources.set(edge.source, { source, sourcePin });
    total += depth;
  }
  if (total > foldable.size) {
    const collapsedAliasParents = [];
    for (const id of foldable.keys()) {
      const parent = incomingByTarget.get(id).source;
      if (foldable.has(parent)) collapsedAliasParents.push([id, parent]);
    }
    for (const [id, info] of sources) info.collapsedAliasHead = id;
    return { sources, collapsedAliasParents };
  }
  for (const [id, info] of sources) {
    info.collapsedAliasNodeIds = [];
    for (let at = id; foldable.has(at); at = incomingByTarget.get(at).source) info.collapsedAliasNodeIds.push(at);
  }
  return { sources };
}
