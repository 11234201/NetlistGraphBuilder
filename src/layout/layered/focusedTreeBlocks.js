const SHARED_SEPARATOR = "\u0000";

/**
 * Decompose the visible fanin cone of one focused cell into immediate-root
 * trees. A node is never copied: membership records every immediate branch
 * that can be reached from that node, so overlap remains explicit.
 */
export function buildFocusedFaninTreeBlocks(nodes, edges) {
  const nodeById = new Map((nodes || []).map((node) => [node.id, node]));
  const roots = [...nodeById.values()]
    .filter((node) => node.isFocusedRoot === true && node.kind === "cell")
    .sort(compareNodes);
  if (roots.length !== 1) return emptyDecomposition();
  const root = roots[0];
  const incoming = new Map();
  for (const edge of [...(edges || [])].sort(compareEdges)) {
    if (!nodeById.has(edge.source) || !nodeById.has(edge.target)) continue;
    const entries = incoming.get(edge.target) || [];
    entries.push(edge.source);
    incoming.set(edge.target, entries);
  }
  for (const entries of incoming.values()) entries.sort(compareIds);

  const branchRoots = [...new Set(incoming.get(root.id) || [])]
    .filter((id) => id !== root.id)
    .sort(compareIds);
  const membership = new Map();
  const queue = [];
  for (const branchId of branchRoots) {
    membership.set(branchId, new Set([branchId]));
    queue.push(branchId);
  }
  // The visible focused graph has bounded depth. A membership bit can enter a
  // node only once, so this work is O(branch-reachable edges), not a retry loop.
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const nodeId = queue[cursor];
    const owners = membership.get(nodeId);
    for (const parentId of incoming.get(nodeId) || []) {
      if (parentId === root.id) continue;
      const parentOwners = membership.get(parentId) || new Set();
      const before = parentOwners.size;
      for (const owner of owners) parentOwners.add(owner);
      membership.set(parentId, parentOwners);
      if (parentOwners.size !== before) queue.push(parentId);
    }
  }

  const entries = [...membership.entries()].map(([nodeId, owners]) => {
    const ownerIds = [...owners].sort(compareIds);
    return Object.freeze({
      nodeId,
      ownerIds: Object.freeze(ownerIds),
      membershipKey: ownerIds.join(SHARED_SEPARATOR),
      shared: ownerIds.length > 1
    });
  }).sort((left, right) => compareIds(left.nodeId, right.nodeId));
  return Object.freeze({
    rootId: root.id,
    branchRootIds: Object.freeze(branchRoots),
    entries: Object.freeze(entries),
    membershipByNodeId: new Map(entries.map((entry) => [entry.nodeId, entry]))
  });
}

function emptyDecomposition() {
  return Object.freeze({
    rootId: null,
    branchRootIds: Object.freeze([]),
    entries: Object.freeze([]),
    membershipByNodeId: new Map()
  });
}

function compareNodes(left, right) {
  return compareIds(left.id, right.id);
}

function compareIds(left, right) {
  return String(left).localeCompare(String(right));
}

function compareEdges(left, right) {
  return compareIds(left.source, right.source) || compareIds(left.target, right.target) ||
    compareIds(left.id || "", right.id || "");
}
