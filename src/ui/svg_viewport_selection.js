// SVG paint only. Selection state and canonical object resolution belong to
// the view session and its domain controller.
const wireIndexes = new WeakMap();
const sharedMemberships = new WeakMap();

export function cssEscape(value) {
  if (globalThis.CSS?.escape) return globalThis.CSS.escape(value);
  return String(value).replace(/[^a-zA-Z0-9_-]/g, character => `\\${character}`);
}

function sharedIds(edge) {
  const encoded = edge.dataset.sharedEdgeIds;
  if (!encoded) return [];
  const prior = sharedMemberships.get(edge);
  if (prior?.encoded === encoded) return prior.ids;
  const ids = JSON.parse(encoded);
  sharedMemberships.set(edge, { encoded, ids });
  return ids;
}

export function matchesSchematicNet(edge, netName, edgeIds) {
  const { net, edgeId } = edge.dataset;
  return (netName !== null && net === netName) || edgeIds.has(edgeId) ||
    sharedIds(edge).some(id => edgeIds.has(id));
}

function append(index, key, edge) {
  if (key == null) return;
  const values = index.get(key);
  if (values) values.push(edge);
  else index.set(key, [edge]);
}

function getWireIndex(mount) {
  const group = mount.querySelector(".edges");
  if (!group || !Number.isInteger(group.childElementCount)) return null;
  const count = group.childElementCount;
  const previous = wireIndexes.get(group);
  if (previous?.count === count) return previous;
  const byNet = new Map(), byId = new Map();
  for (const edge of group.children) {
    if (!edge.classList.contains("edge")) continue;
    append(byNet, edge.dataset.net, edge);
    append(byId, edge.dataset.edgeId, edge);
    for (const id of sharedIds(edge)) if (id !== edge.dataset.edgeId) append(byId, id, edge);
  }
  const index = { count, byNet, byId };
  wireIndexes.set(group, index);
  return index;
}

function findEdges(mount, netName, edgeIds) {
  const index = getWireIndex(mount);
  if (!index) {
    const ids = new Set(edgeIds);
    return [...mount.querySelectorAll(".edge")].filter(edge => matchesSchematicNet(edge, netName, ids));
  }
  const candidates = new Set(index.byNet.get(netName));
  for (const id of edgeIds) for (const edge of index.byId.get(id) || []) candidates.add(edge);
  return candidates;
}

export function clearSvgSelection(mount, className = "is-selected") {
  const selector = className === "is-selected"
    ? ".node.is-selected, .edge.is-selected, [data-pin-name].is-selected"
    : ".is-compare-counterpart";
  for (const element of mount.querySelectorAll(selector)) element.classList.remove(className);
}

export function paintSvgSelection(mount, {
  netName = null, edgeIds = [], nodeIds = [], pinIds = []
} = {}, className = "is-selected") {
  for (const id of nodeIds) {
    const node = mount.querySelector(`[data-node-id="${cssEscape(id)}"]`);
    node?.classList.add(className);
    for (const pin of pinIds) {
      for (const marker of node?.querySelectorAll(`[data-pin-terminal="${cssEscape(pin)}"]`) || []) {
        marker.classList.add(className);
      }
    }
  }
  if (netName || edgeIds.length) {
    for (const edge of findEdges(mount, netName, edgeIds)) edge.classList.add(className);
  }
}

export function paintSvgCompare(mount, compare) {
  const { matchedNodeIds, unmatchedNodeIds, matchedNetNames } = compare || {};
  function apply(element, matches, unmatched) {
    element.classList[matches ? "add" : "remove"]("is-compare-match");
    element.classList[unmatched ? "add" : "remove"]("is-compare-unmatched");
  }
  for (const node of mount.querySelectorAll(".node")) {
    const id = node.dataset.nodeId;
    apply(node, matchedNodeIds?.has(id), unmatchedNodeIds?.has(id));
  }
  for (const edge of mount.querySelectorAll(".edge")) {
    const matches = matchedNetNames?.has(edge.dataset.net);
    apply(edge, matches, compare && !matches);
  }
}
