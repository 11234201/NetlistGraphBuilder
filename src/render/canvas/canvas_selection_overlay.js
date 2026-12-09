import { applySceneTransform, clearCanvas } from "./canvas_renderer.js";

const EMPTY_SELECTION = Object.freeze({ nodeIds: Object.freeze([]), netName: null, netNames: Object.freeze([]),
  edgeIds: Object.freeze([]), pinIds: Object.freeze([]) });

export function createCanvasSelectionOverlay(scene, painter, context) {
  let selection = EMPTY_SELECTION;
  let counterpart = EMPTY_SELECTION;
  let path = EMPTY_SELECTION;
  const resolvedBySelection = new WeakMap();

  function draw(view, detail, draggedNodeId) {
    clearCanvas(context);
    if (!view?.width || !view.height) return;
    applySceneTransform(context, view);
    for (const spec of [path, counterpart, selection]) {
      if (spec === EMPTY_SELECTION) continue;
      const { nodes, wires, pins } = resolve(spec);
      if (detail === "overview") painter.drawOverviewHighlights(context, wires, view.projection.scale);
      else for (const wire of wires) painter.drawWireHighlight(context, wire, detail, view.projection.scale);
      for (const node of nodes) {
        if (node.id !== draggedNodeId) painter.drawNodeHighlight(context, node, detail, { pins });
      }
    }
  }

  function resolve(spec) {
    let result = resolvedBySelection.get(spec);
    if (result) return result;
    const indexes = scene.indexes;
    const wires = new Set();
    const nets = spec.netName ? [spec.netName, ...spec.netNames] : spec.netNames;
    for (const net of nets) {
      for (const item of indexes.wireItemsByNet.get(net) || []) wires.add(item);
    }
    for (const id of spec.edgeIds) {
      for (const item of indexes.wireItemsByEdgeId.get(id) || []) wires.add(item);
    }
    const nodes = spec.nodeIds.map(id => indexes.nodeById.get(id)).filter(Boolean);
    result = { nodes, wires: [...wires], pins: new Set(spec.pinIds) };
    resolvedBySelection.set(spec, result);
    return result;
  }

  return Object.freeze({
    draw,
    getSelection: () => selection,
    setSelection(value) { selection = normalizeSelection(value); },
    setHighlights(value) {
      if (Object.hasOwn(value, "counterpart")) counterpart = normalizeSelection(value.counterpart);
      if (Object.hasOwn(value, "path")) path = normalizeSelection(value.path);
    }
  });
}

function normalizeSelection(value) {
  if (!value) return EMPTY_SELECTION;
  const { nodeIds = [], edgeIds = [], pinIds = [], netName = null, netNames = [] } = value;
  const keys = items => Object.freeze([...new Set(items)]);
  const selection = { nodeIds: keys(nodeIds), netName, netNames: keys(netNames), edgeIds: keys(edgeIds), pinIds: keys(pinIds) };
  return selection.nodeIds.length || selection.netName || selection.netNames.length || selection.edgeIds.length
    ? Object.freeze(selection) : EMPTY_SELECTION;
}
