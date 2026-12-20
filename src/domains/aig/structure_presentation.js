import { svgElement as el, svgText } from "../../render/svg_scene_renderer.js";
import { SpatialHashIndex } from "../../layout/spatialIndex.js";
import { nodeBox } from "../../layout/orthogonalRouting.js";
import { createStructureQuery, AIG_BLOCK_NAMES } from "./structure_query.js";
import { compareStructureId } from "./structure_index.js";

export const AIG_STRUCTURE_COLORS = Object.freeze({ a: "#1776c8", b: "#c16a16", path: "#087587", stem: "#087587", merge: "#087587", block: "#7950b6", boundary: "#7950b6" });
const labelCache = new WeakMap();
const MAX_LABEL_NEIGHBORS = 256;
const LABEL_GAP = 2;

function candidates(node, text, endpoint = false) {
  const width = text.length * 6.2 + 10, height = 17;
  const x = node.x + (node.width - width) / 2, y = node.y + (node.height - height) / 2;
  // Endpoint text also clears the selection halo outside the node box.
  const vertical = endpoint ? 9 : 4, horizontal = endpoint ? 9 : 5;
  const above = { x, y: node.y - height - vertical, width, height };
  const below = { x, y: node.y + node.height + vertical, width, height };
  const right = { x: node.x + node.width + horizontal, y, width, height };
  const left = { x: node.x - width - horizontal, y, width, height };
  return endpoint ? [right, left, above, below] : [above, below, right, left];
}

function overlaps(bounds, other) {
  return bounds.left < other.x + other.width && bounds.right > other.x &&
    bounds.top < other.y + other.height && bounds.bottom > other.y;
}

function available(box, bounds, occupied, labelsVisible = true) {
  if (box.x < 0 || box.y < 0 || box.x + box.width > bounds.width || box.y + box.height > bounds.height) return false;
  const padded = nodeBox(box, LABEL_GAP);
  const neighbors = occupied.query(padded);
  return neighbors.length <= MAX_LABEL_NEIGHBORS &&
    !neighbors.some(other => (labelsVisible || !other.blockLabel) && overlaps(padded, other));
}

function labelLayout(geometry, data, query, needsEndpoints, labelsVisible) {
  if (!data) return { labels: new Map() };
  let byData = labelCache.get(geometry);
  if (!byData) { byData = new WeakMap(); labelCache.set(geometry, byData); }
  const cached = byData.get(data);
  if (cached?.positions) return cached;
  if (!needsEndpoints && (!query.uniqueRoots || !labelsVisible)) {
    if (cached) return cached;
    const empty = { labels: new Map() };
    byData.set(data, empty);
    return empty;
  }
  // A newly populated map tells the canvas to install labels on first reveal.
  const labels = !query.uniqueRoots && cached ? cached.labels : new Map();
  const occupied = new SpatialHashIndex(), positions = new Map();
  for (const node of geometry.nodes) { occupied.insert(node, nodeBox(node)); positions.set(node.id, node); }
  for (const [id, blocks] of [...query.rootEntries()].sort(([a], [b]) => compareStructureId(a, b))) {
    const node = positions.get(id);
    if (!node) continue;
    const names = [...new Set(blocks.map((block) => AIG_BLOCK_NAMES[block.kind]))].sort();
    const text = names.join(" / ");
    const box = candidates(node, text).find(slot => available(slot, geometry.bounds, occupied));
    if (!box) continue; // The list remains authoritative when no safe label slot exists.
    occupied.insert({ ...box, blockLabel: true }, nodeBox(box));
    labels.set(id, el("g", { class: "aig-block-label", "pointer-events": "none" }, [
      el("rect", { ...box, rx: 3, fill: "#ffffff", stroke: "#cbd5e1", "stroke-width": 1 }),
      el("text", { x: box.x + box.width / 2, y: box.y + 12, "text-anchor": "middle", "font-family": "Arial", "font-size": 10, fill: "#334155" }, [svgText(text)])
    ]));
  }
  const layout = { labels, occupied, positions };
  byData.set(data, layout);
  return layout;
}

function endpointLabels({ positions, occupied }, bounds, selected, labelsVisible) {
  const slots = (id, text) => {
    const node = positions.get(id);
    return node ? candidates(node, text, true).filter(box => available(box, bounds, occupied, labelsVisible)) : [];
  };
  // At most four slots per endpoint. Keep this pair local so changing the
  // selection cannot leave reservations in the cached block label index.
  const stems = slots(selected.stemId, "Stem"), merges = slots(selected.mergeId, "Merge");
  for (const stem of stems) {
    const padded = nodeBox(stem, LABEL_GAP);
    const merge = merges.find(box => !overlaps(padded, box));
    if (merge) return { stem, merge };
  }
  return stems.length ? { stem: stems[0] } : { merge: merges[0] };
}

export function createStructurePresentation(geometry, view = {}, policy = {}) {
  const query = createStructureQuery(view.data), selected = query?.get(view.selectedId);
  const nodeRoles = new Map(), edgeRoles = new Map();
  if (selected?.category === "block") {
    for (const id of selected.boundaryIds) nodeRoles.set(id, "boundary");
    for (const id of selected.nodeIds) nodeRoles.set(id, "block");
    for (const id of selected.edgeIds) edgeRoles.set(id, "block");
  } else if (selected) {
    const detail = view.detail?.id === selected.id ? view.detail : null;
    for (const id of detail?.nodeIds || selected.paths.flatMap((path) => path.nodeIds)) nodeRoles.set(id, "path");
    for (const id of detail?.edgeIds || selected.paths.flatMap((path) => path.edgeIds)) edgeRoles.set(id, "path");
    selected.paths.forEach((path, slot) => { for (const id of path.edgeIds) edgeRoles.set(id, slot ? "b" : "a"); });
    nodeRoles.set(selected.stemId, "stem"); nodeRoles.set(selected.mergeId, "merge");
  }
  const pair = selected?.category === "reconvergence", labelsVisible = policy.structureLabels !== false;
  const layout = labelLayout(geometry, view.data, query, pair, labelsVisible);
  const endpoints = pair ? endpointLabels(layout, geometry.bounds, selected, labelsVisible) : {};
  return { active: Boolean(selected), dim: policy.structureDim !== false, labelsVisible,
    nodeRoles, edgeRoles, labels: layout.labels,
    edgeStyle(id) { const role = edgeRoles.get(id); return role ? { stroke: AIG_STRUCTURE_COLORS[role], "stroke-width": 3.2 } : null; },
    nodeOverlay(positioned) {
      const role = nodeRoles.get(positioned.id);
      if (!role) return [];
      const color = AIG_STRUCTURE_COLORS[role];
      const parts = [el("rect", { class: "aig-analysis-halo", x: positioned.x - 6, y: positioned.y - 6,
        width: positioned.width + 12, height: positioned.height + 12, rx: 8, fill: "none", stroke: color,
        "stroke-width": role === "boundary" ? 2 : 3, opacity: 0.65, "pointer-events": "none" })];
      const box = endpoints[role];
      if (box) parts.push(el("text", { class: "aig-analysis-role-label", x: box.x + box.width / 2,
        y: box.y + 12, "text-anchor": "middle", "font-family": "Arial", "font-size": 10, fill: color, "pointer-events": "none" }, [svgText(role === "stem" ? "Stem" : "Merge")]));
      return parts;
    }
  };
}
