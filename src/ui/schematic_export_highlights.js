import { getViewportHost } from "./viewport_host.js";
import { CELL_MAPPING_CHANGES } from "../contracts/provider_snapshot.js";

const highlightClasses = ["is-selected", "is-compare-counterpart", "is-compare-match", "is-compare-unmatched",
  ...CELL_MAPPING_CHANGES.map(kind => "is-mapping-" + kind)];
const mappingKinds = new Set(CELL_MAPPING_CHANGES);

// Export the committed scene at full detail. Only transient highlight classes
// come from the visible side, so pan, zoom and live gesture styles stay local.
export function withSchematicExportHighlights(scene, mount) {
  const host = getViewportHost(mount);
  if (host?.backend === "canvas") return withCanvasHighlights(scene, host.getSelection(), host.getMappingHighlights?.());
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
  function decorate(primitives, readClasses) {
    return primitives.map(primitive => {
      const attributes = primitive.attributes;
      const classes = readClasses(attributes || {});
      if (!classes) return primitive;
      return { ...primitive, attributes: { ...attributes, class: attributes.class + " " + classes } };
    });
  }
  return { ...scene,
    readNodes: (start, end) => decorate(scene.readNodes(start, end), attributes => nodes.get(attributes["data-node-id"])),
    readEdges: (start, end) => decorate(scene.readEdges(start, end), attributes => {
      const net = attributes["data-net"];
      const fallback = nets.get(net);
      if (!fallback) return undefined;
      const key = segmentKey(net, attributes["data-edge-id"], attributes["data-shared-edge-ids"]);
      return segments.get(key) ?? fallback;
    })
  };
}

function withCanvasHighlights(scene, selection, suppliedMapping) {
  const nodeIds = new Set(selection?.nodeIds || []);
  const edgeIds = new Set(selection?.edgeIds || []);
  const netName = selection?.netName;
  const mapping = new Map([...suppliedMapping || []].filter(([id, kind]) => typeof id === "string" && mappingKinds.has(kind)));
  if (!nodeIds.size && !edgeIds.size && !netName && !mapping.size) return scene;
  const selected = primitive => ({
    ...primitive, attributes: { ...primitive.attributes, class: primitive.attributes.class + " is-selected" }
  });
  return { ...scene,
    readNodes: (start, end) => scene.readNodes(start, end).map(primitive => {
      const id = primitive.attributes["data-node-id"], kind = mapping.get(id);
      if (!kind) return nodeIds.has(id) ? selected(primitive) : primitive;
      const classes = (nodeIds.has(id) ? "is-selected " : "") + "is-mapping-" + kind;
      return { ...primitive, attributes: { ...primitive.attributes, class: primitive.attributes.class + " " + classes } };
    }),
    readEdges: (start, end) => scene.readEdges(start, end).map(primitive => {
      const { "data-net": net, "data-edge-id": edgeId, "data-shared-edge-ids": shared } = primitive.attributes;
      return (netName && net === netName) || edgeIds.has(edgeId) || (shared && JSON.parse(shared).some(id => edgeIds.has(id)))
        ? selected(primitive) : primitive;
    })
  };
}

function readHighlightClasses(item) {
  return highlightClasses.filter(name => item.classList.contains(name)).join(" ");
}

function segmentKey(net, edgeId, sharedEdgeIds) {
  return JSON.stringify([net, edgeId, sharedEdgeIds]);
}
