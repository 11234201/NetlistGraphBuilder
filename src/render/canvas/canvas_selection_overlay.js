import { applySceneTransform, clearCanvas } from "./canvas_renderer.js";

const EMPTY_SELECTION = Object.freeze({ nodeIds: Object.freeze([]), netName: null, netNames: Object.freeze([]),
  edgeIds: Object.freeze([]), pinIds: Object.freeze([]) });

export function createCanvasSelectionOverlay(scene, painter, context) {
  let selection = EMPTY_SELECTION;
  let counterpart = EMPTY_SELECTION;
  let path = EMPTY_SELECTION;
  let groups = [];
  let wiresById;
  const resolvedBySelection = new WeakMap();
  const visibleByView = new WeakMap();

  function draw(view, detail, draggedNodeId) {
    clearCanvas(context);
    if (!view?.width || !view.height) return;
    applySceneTransform(context, view);
    for (const spec of [...groups, path, counterpart, selection]) {
      if (spec === EMPTY_SELECTION) continue;
      const resolved = resolve(spec);
      const { nodes, pins } = resolved;
      const wires = visibleWires(view, resolved);
      if (detail === "overview") painter.drawOverviewHighlights(context, wires, view.projection.scale, spec.groupClass);
      else for (const wire of wires) painter.drawWireHighlight(context, wire, detail, view.projection.scale, "selected", spec.groupClass);
      for (const node of nodes) {
        if (node.id !== draggedNodeId) painter.drawNodeHighlight(context, node, detail, { pins, groupClass: spec.groupClass });
      }
    }
  }

  // Use the committed base paint's culling result, keeping the complete
  // selection for the next pan. Never compile an offscreen wire primitive.
  function visibleWires(view, resolved) {
    const { wireIndexes } = view;
    const { wires } = resolved;
    if (!wireIndexes || !wires.size) return resolved.all ??= [...wires];
    const result = [];
    if (wireIndexes.length <= wires.size) {
      for (const index of wireIndexes) {
        const wire = scene.wireItems[index];
        if (wires.has(wire)) result.push(wire);
      }
    } else {
      let visible = visibleByView.get(view);
      if (!visible) {
        visible = new Set(wireIndexes.map(index => scene.wireItems[index]));
        visibleByView.set(view, visible);
      }
      for (const wire of wires) if (visible.has(wire)) result.push(wire);
    }
    return result;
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
    indexes.addEdgeWires(wires, spec.edgeIds);
    if (spec.wireIds?.length) {
      wiresById ??= new Map(scene.wireItems.map(wire => [wire.id, wire]));
      for (const id of spec.wireIds) if (wiresById.has(id)) wires.add(wiresById.get(id));
    }
    const nodes = spec.nodeIds.map(id => indexes.nodeById.get(id)).filter(Boolean);
    result = { nodes, wires, pins: new Set(spec.pinIds) };
    resolvedBySelection.set(spec, result);
    return result;
  }

  return Object.freeze({
    draw,
    getSelection: () => selection,
    getCounterpart: () => counterpart,
    setSelection(value) { selection = normalizeSelection(value); },
    setHighlights(value) {
      // Domain presentation classes are opaque here. Resolve identifiers once;
      // drawing only consumes the immutable scene and its existing primitives.
      if (Object.hasOwn(value, "groups")) groups = (value.groups || []).map(normalizeGroup);
      if (Object.hasOwn(value, "counterpart")) counterpart = normalizeSelection(value.counterpart);
      if (Object.hasOwn(value, "path")) path = normalizeSelection(value.path);
    }
  });
}

function normalizeGroup(value) {
  if (typeof value?.groupClass !== "string" || value.groupClass.length > 256 ||
      !/^[a-zA-Z_][\w-]*(?: [a-zA-Z_][\w-]*)*$/.test(value.groupClass)) {
    throw new TypeError("Highlight groups require bounded CSS class names");
  }
  return Object.freeze({ ...normalizeSelection(value), groupClass: value.groupClass,
    wireIds: Object.freeze([...new Set(value.wireIds || [])]) });
}

function normalizeSelection(value) {
  if (!value) return EMPTY_SELECTION;
  const { nodeIds = [], edgeIds = [], pinIds = [], netName = null, netNames = [] } = value;
  const keys = items => Object.freeze([...new Set(items)]);
  const selection = { nodeIds: keys(nodeIds), netName, netNames: keys(netNames), edgeIds: keys(edgeIds), pinIds: keys(pinIds) };
  return selection.nodeIds.length || selection.netName || selection.netNames.length || selection.edgeIds.length
    ? Object.freeze(selection) : EMPTY_SELECTION;
}
