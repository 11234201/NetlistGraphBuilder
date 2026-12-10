import { svgElement, svgText } from "./svg_scene_renderer.js";

const BOX_PADDING = 8;
const LABEL_HEIGHT = 18;
const NEIGHBOR_SIZE_MULTIPLIER = 6;

export function createHierarchyGroupOverlay(nodes, edges, rootModuleName) {
  const entries = new Map();
  for (const node of nodes) {
    if (!Array.isArray(node.hierarchyPath) || ![node.x, node.y, node.width, node.height].every(Number.isFinite)) continue;
    entries.set(node.id, { node, key: JSON.stringify(node.hierarchyPath), parent: node.id });
  }
  function root(entry) {
    const parent = entries.get(entry.parent);
    if (parent !== entry) entry.parent = root(parent).node.id;
    return entries.get(entry.parent);
  }
  for (const edge of edges) {
    const left = entries.get(edge.source), right = entries.get(edge.target);
    if (!left || !right || left.key !== right.key || !nearby(left.node, right.node)) continue;
    const a = root(left), b = root(right);
    if (a !== b) {
      if (a.node.id < b.node.id) b.parent = a.node.id;
      else a.parent = b.node.id;
    }
  }
  const groups = new Map();
  for (const entry of entries.values()) {
    const { node, key } = entry;
    const representative = root(entry).node.id;
    let bounds = groups.get(representative);
    if (!bounds) groups.set(representative, bounds = { key, path: node.hierarchyPath, left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity });
    bounds.left = Math.min(bounds.left, node.x);
    bounds.top = Math.min(bounds.top, node.y);
    bounds.right = Math.max(bounds.right, node.x + node.width);
    bounds.bottom = Math.max(bounds.bottom, node.y + node.height);
  }
  return Object.freeze([...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, bounds]) => frame(id, bounds, rootModuleName)));
}

function nearby(left, right) {
  const limit = NEIGHBOR_SIZE_MULTIPLIER * Math.max(left.width, left.height, right.width, right.height);
  return Math.hypot(left.x - right.x, left.y - right.y) <= limit;
}

function frame(id, bounds, rootModuleName) {
  const x = Math.max(0, bounds.left - BOX_PADDING);
  const y = Math.max(0, bounds.top - LABEL_HEIGHT);
  const width = bounds.right - x + BOX_PADDING;
  const height = bounds.bottom - y + BOX_PADDING;
  const label = [rootModuleName, ...bounds.path].filter(Boolean).join("/");
  return svgElement("g", { class: "hierarchy-group", "data-hierarchy-group": id,
    "data-occurrence-path": bounds.key, "pointer-events": "none", "aria-hidden": "true" }, [
    svgElement("rect", { class: "hierarchy-group-outline", x, y, width, height, rx: 5,
      fill: "#edf1f8", "fill-opacity": 0.6, stroke: "#94a3b8", "stroke-dasharray": "5 4" }),
    svgElement("rect", { class: "hierarchy-group-rail", x, y, width: 3, height, fill: "#a5b4cb" }),
    svgElement("text", { class: "hierarchy-group-label", x: x + BOX_PADDING, y: y + 12,
      fill: "#435674", "font-size": 10, "font-weight": 600 }, [svgText(label)])
  ]);
}
