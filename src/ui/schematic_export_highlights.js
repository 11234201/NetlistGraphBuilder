import { getViewportHost } from "./viewport_host.js";
import { CELL_MAPPING_CHANGES } from "../contracts/provider_snapshot.js";

const highlightClasses = ["is-selected", "is-compare-counterpart", "is-compare-match", "is-compare-unmatched",
  ...CELL_MAPPING_CHANGES.map(kind => "is-mapping-" + kind)];
const mappingKinds = new Set(CELL_MAPPING_CHANGES);

// Export the committed scene at full detail. Only transient highlight classes
// come from the visible side, so pan, zoom and live gesture styles stay local.
export function withSchematicExportHighlights(scene, mount) {
  const host = getViewportHost(mount);
  if (host?.backend === "canvas") return withCanvasHighlights(scene, host);
  const nodes = new Map();
  const nets = new Map();
  const selector = highlightClasses.map(name => "." + name).join(",");
  for (const item of mount.querySelectorAll(selector)) {
    const classes = readHighlightClasses(item);
    if (item.dataset.nodeId !== undefined) nodes.set(item.dataset.nodeId, classes);
    if (item.dataset.net !== undefined) nets.set(item.dataset.net, classes);
  }
  if (!nodes.size && !nets.size) return scene;

  // Several segments can share a net name but carry different branches.
  // Record explicitly unhighlighted segments as well as highlighted ones.
  const segments = new Map();
  if (nets.size) {
    for (const item of mount.querySelectorAll(".edge[data-net][data-edge-id]")) {
      const { net, edgeId, sharedEdgeIds } = item.dataset;
      if (nets.has(net)) segments.set(segmentKey(net, edgeId, sharedEdgeIds), readHighlightClasses(item));
    }
  }
  return withHighlights(scene,
    attributes => nodes.get(attributes["data-node-id"]),
    attributes => {
      const net = attributes["data-net"];
      const fallback = nets.get(net);
      if (!fallback) return undefined;
      const key = segmentKey(net, attributes["data-edge-id"], attributes["data-shared-edge-ids"]);
      return segments.get(key) ?? fallback;
    });
}

function withCanvasHighlights(scene, host) {
  const selection = indexSelection(host.getSelection());
  const counterpart = indexSelection(host.getCounterpart?.());
  const compare = host.getCompareHighlights?.();
  const mapping = new Map();
  for (const [id, kind] of host.getMappingHighlights?.() || []) {
    if (typeof id === "string" && mappingKinds.has(kind)) mapping.set(id, kind);
  }
  if (!selection && !counterpart && !compare && !mapping.size) return scene;
  return withHighlights(scene,
    attributes => {
      const id = attributes["data-node-id"];
      return classesFor(selection?.nodeIds.has(id), counterpart?.nodeIds.has(id),
        compare?.matchesNode(id), compare?.isUnmatchedNode(id), mapping.get(id));
    },
    attributes => {
      const { "data-net": net, "data-edge-id": edgeId, "data-shared-edge-ids": shared } = attributes;
      let sharedIds;
      const selected = spec => spec && (spec.netName === net || spec.edgeIds.has(edgeId) ||
        (spec.edgeIds.size && shared && (sharedIds ??= JSON.parse(shared)).some(id => spec.edgeIds.has(id))));
      const matched = compare?.matchesNet(net);
      return classesFor(selected(selection), selected(counterpart), matched, compare && !matched);
    });
}

function indexSelection(value) {
  const nodeIds = new Set(value?.nodeIds), edgeIds = new Set(value?.edgeIds), netName = value?.netName ?? null;
  return nodeIds.size || edgeIds.size || netName ? { nodeIds, edgeIds, netName } : null;
}

function classesFor(selected, counterpart, matched, unmatched, mapping) {
  // Keep the same canonical order as the SVG class whitelist.
  return [selected && "is-selected", counterpart && "is-compare-counterpart", matched && "is-compare-match",
    unmatched && "is-compare-unmatched", mapping && "is-mapping-" + mapping].filter(Boolean).join(" ");
}

function withHighlights(scene, nodeClasses, edgeClasses) {
  function decorate(primitives, readClasses) {
    return primitives.map(primitive => {
      const attributes = primitive.attributes;
      const classes = readClasses(attributes || {});
      if (!classes) return primitive;
      return { ...primitive, attributes: { ...attributes, class: attributes.class + " " + classes } };
    });
  }
  return { ...scene,
    readNodes: (start, end) => decorate(scene.readNodes(start, end), nodeClasses),
    readEdges: (start, end) => decorate(scene.readEdges(start, end), edgeClasses)
  };
}

function readHighlightClasses(item) {
  return highlightClasses.filter(name => item.classList.contains(name)).join(" ");
}

function segmentKey(net, edgeId, sharedEdgeIds) {
  return JSON.stringify([net, edgeId, sharedEdgeIds]);
}
