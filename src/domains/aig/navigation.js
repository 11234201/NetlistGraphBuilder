const indexes = new WeakMap();

// Exact command references must see every matching object in the requested
// namespace, independently of popup ranking and pagination.
export function aigNavigationNames(model, name, field) {
  if (!indexes.has(model)) {
    const sourceId = new Map(), mappedName = new Map(), labels = new Map();
    function put(index, key, id) {
      if (!key) return;
      const ids = index.get(key);
      if (!ids) index.set(key, [id]);
      else if (ids.at(-1) !== id) ids.push(id);
    }
    for (const node of model.nodes) {
      put(labels, node.label, node.id);
      for (const ref of node.sourceRefs) {
        put(sourceId, ref.id, node.id);
        put(labels, ref.label, node.id);
      }
      for (const mapping of node.nameMappings || []) put(mappedName, mapping.name, node.id);
    }
    indexes.set(model, { sourceId, mappedName, labels });
  }
  const { sourceId, mappedName, labels } = indexes.get(model);
  if (field) return [...((field === "sourceId" ? sourceId : mappedName).get(name) || [])];
  return [...new Set([...(sourceId.get(name) || []), ...(mappedName.get(name) || []), ...(labels.get(name) || [])])];
}

export function aigNavigationTarget(workspace, id) {
  const { path, positionedNodes, query, displayQuery } = workspace;
  if (path && !path.nodeIds.has(id) && !path.edgeIds.has(id)) return { code: "OUTSIDE_PATH" };
  const node = positionedNodes.get(id);
  if (node) return { bounds: node };
  const edge = query.edgeById.get(id);
  if (!edge && !query.nodeById.has(id)) return { code: "OBJECT_NOT_FOUND" };
  if (!edge) return { roots: [id] };
  const start = positionedNodes.get(edge.source), end = positionedNodes.get(edge.target);
  if (!start || !end || !displayQuery.edgeById.has(id)) return { roots: [edge.source, edge.target] };
  const x = Math.min(start.x, end.x), y = Math.min(start.y, end.y);
  return { bounds: { x, y, width: Math.max(start.x + start.width, end.x + end.width) - x,
    height: Math.max(start.y + start.height, end.y + end.height) - y } };
}
