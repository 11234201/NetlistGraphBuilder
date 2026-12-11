// SVG paint only. Selection state and canonical object resolution belong to
// the view session and its domain controller.
import { CELL_MAPPING_CHANGES } from "../contracts/provider_snapshot.js";
const mappingChanges = new Set(CELL_MAPPING_CHANGES);
const selectedElements = new WeakMap();
const recentWireQueries = new WeakMap();
const sharedMemberships = new WeakMap();
const MAX_EDGE_SELECTOR_IDS = 24;
const EMPTY_ELEMENTS = new Set();

export function cssEscape(value) {
  if (globalThis.CSS?.escape) return globalThis.CSS.escape(value);
  return String(value).replace(/[^a-zA-Z0-9_-]/g, character => `\\${character}`);
}

function sharedIds(edge) {
  const encoded = readWireAttribute(edge, "shared-edge-ids", "sharedEdgeIds");
  if (!encoded) return [];
  const prior = sharedMemberships.get(edge);
  if (prior?.encoded === encoded) return prior.ids;
  const ids = JSON.parse(encoded);
  sharedMemberships.set(edge, { encoded, ids });
  return ids;
}

export function matchesSchematicNet(edge, netName, edgeIds) {
  if (netName !== null && readWireAttribute(edge, "net", "net") === netName) return true;
  return edgeIds.size > 0 && (edgeIds.has(readWireAttribute(edge, "edge-id", "edgeId")) ||
    sharedIds(edge).some(id => edgeIds.has(id)));
}

function readWireAttribute(edge, attribute, datasetKey) {
  return edge.getAttribute ? edge.getAttribute(`data-${attribute}`) : edge.dataset[datasetKey];
}

function readDrawingGroup(svg, className) {
  const content = svg.firstElementChild;
  if (content?.classList?.contains("schematic-content")) {
    return [...content.children].find(group => group.classList.contains(className));
  }
  return svg.querySelector(`.${className}`);
}

function queryWires(group, netName, edgeIds) {
  const ids = new Set(edgeIds);
  const matches = new Set();
  let candidates;
  if (ids.size <= MAX_EDGE_SELECTOR_IDS) {
    const selectors = netName === null ? [] : [`.edge[data-net="${cssEscape(netName)}"]`];
    for (const id of ids) {
      selectors.push(`.edge[data-edge-id="${cssEscape(id)}"]`,
        `.edge[data-shared-edge-ids*="${cssEscape(JSON.stringify(id))}"]`);
    }
    candidates = group.querySelectorAll(selectors.join(","));
  } else {
    // Large fanout is cheaper as one pass than a rule per logical edge.
    candidates = group.children;
  }
  for (const wire of candidates) {
    if (matchesSchematicNet(wire, netName, ids)) matches.add(wire);
  }
  return matches;
}

function findEdges(svg, netName, edgeIds) {
  const group = readDrawingGroup(svg, "edges");
  if (!group?.querySelectorAll) {
    const ids = new Set(edgeIds);
    return [...(group?.children || svg.querySelectorAll(".edge"))].filter(edge => matchesSchematicNet(edge, netName, ids));
  }
  const count = group.childElementCount, last = group.lastElementChild;
  const previous = recentWireQueries.get(group);
  if (previous?.count === count && previous.last === last && previous.netName === netName &&
    previous.edgeIds.length === edgeIds.length && edgeIds.every((id, index) => id === previous.edgeIds[index])) {
    return previous.matches;
  }
  const matches = queryWires(group, netName, edgeIds);
  recentWireQueries.set(group, { count, last, netName, edgeIds: edgeIds.slice(), matches });
  return matches;
}

export function setSvgSelection(svg, selection, className = "is-selected") {
  const { netName = null, edgeIds = [], nodeIds = [], pinIds = [] } = selection || {};
  const active = selectedElements.get(svg);
  const previous = active?.get(className) || EMPTY_ELEMENTS;
  if (!previous.size && !nodeIds.length && !netName && !edgeIds.length) return;
  const next = new Set();
  const nodes = nodeIds.length ? readDrawingGroup(svg, "nodes") || svg : null;
  for (const id of nodeIds) {
    const node = nodes.querySelector(`[data-node-id="${cssEscape(id)}"]`);
    if (!node) continue;
    next.add(node);
    for (const pin of pinIds) {
      for (const marker of node.querySelectorAll(`[data-pin-terminal="${cssEscape(pin)}"]`)) {
        next.add(marker);
      }
    }
  }
  if (netName || edgeIds.length) {
    for (const edge of findEdges(svg, netName, edgeIds)) next.add(edge);
  }
  for (const element of previous) if (!next.has(element)) element.classList.remove(className);
  for (const element of next) if (!previous.has(element)) element.classList.add(className);
  if (next.size) {
    const tracked = active || new Map();
    tracked.set(className, next);
    selectedElements.set(svg, tracked);
  } else active?.delete(className);
}

export function paintSvgCompare(mount, compare) {
  const { matchedNodeIds, unmatchedNodeIds, matchedNetNames, mappingKinds } = compare || {};
  function apply(element, matches, unmatched) {
    element.classList[matches ? "add" : "remove"]("is-compare-match");
    element.classList[unmatched ? "add" : "remove"]("is-compare-unmatched");
  }
  for (const node of mount.querySelectorAll(".node")) {
    const id = node.dataset.nodeId;
    apply(node, matchedNodeIds?.has(id), unmatchedNodeIds?.has(id));
    const kind = mappingKinds?.get(id);
    for (const change of CELL_MAPPING_CHANGES) node.classList[change === kind ? "add" : "remove"]("is-mapping-" + change);
    if (mappingChanges.has(kind)) node.setAttribute("data-mapping-change", kind);
    else node.removeAttribute("data-mapping-change");
  }
  for (const edge of mount.querySelectorAll(".edge")) {
    const matches = matchedNetNames?.has(edge.dataset.net);
    apply(edge, matches, compare && !matches);
  }
}
