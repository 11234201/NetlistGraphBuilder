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
  const visibleNodes = visibilityCache(scene.nodes);
  const visibleWires = visibilityCache(scene.wireItems);

  function hasContent() {
    return selection !== EMPTY_SELECTION || path !== EMPTY_SELECTION ||
      counterpart !== EMPTY_SELECTION || groups.length > 0;
  }

  function draw(view, detail, draggedNodeId) {
    clearCanvas(context);
    if (!view?.width || !view.height || !hasContent()) return false;
    let drew = false;
    applySceneTransform(context, view);
    const scale = view.projection.scale;
    const foreground = [path, counterpart, selection].filter(spec => spec !== EMPTY_SELECTION);
    // Defer shared primitives to the foreground pass. Match physical objects,
    // so a selected logical edge does not recolor every branch of a trunk.
    const selected = groups.length ? foreground.map(resolve) : [];
    const wireLayers = selected.filter(layer => layer.wires.size);
    const outlines = new Map();
    for (const spec of [...groups, ...foreground]) {
      const resolved = resolve(spec);
      const { pins } = resolved;
      const nodes = visibleNodes(view, view.nodeIndexes, resolved.nodes);
      let wires = view.wireIndexes
        ? visibleWires(view, view.wireIndexes, resolved.wires)
        : (resolved.all ??= [...resolved.wires]);
      if (spec.groupClass && wireLayers.length) {
        wires = wires.filter(wire => {
          if (!wireLayers.some(layer => layer.wires.has(wire))) return true;
          outlines.set(wire, spec.groupClass);
          return false;
        });
      }
      if (wires.length) drew = true;
      if (wires.length && detail === "overview") {
        drawOverview(wires, scale, spec.groupClass, outlines, view.compare?.matchedNetNames);
      } else for (const wire of wires) {
        const group = outlines.get(wire);
        const groupClass = spec.groupClass || group;
        const unmatched = view.compare && !view.compare.matchedNetNames.has(wire.selectionNet ?? wire.net);
        painter.drawWireHighlight(context, wire, detail, scale, unmatched ? "unmatched" : "selected", groupClass, Boolean(group));
      }
      for (const node of nodes) {
        if (node.id === draggedNodeId) continue;
        if (spec.groupClass && selected.some(layer => layer.nodes.has(node))) {
          outlines.set(node, spec.groupClass);
          continue;
        }
        const group = outlines.get(node);
        const groupClass = spec.groupClass || group;
        const unmatched = view.compare?.unmatchedNodeIds.has(node.id);
        drew = true;
        painter.drawNodeHighlight(context, node, detail, { pins, groupClass, selected: Boolean(group), scale,
          kind: unmatched ? "unmatched" : "selected" });
      }
    }
    return drew;
  }

  function drawOverview(wires, scale, groupClass, outlines, matchedNetNames) {
    if (groupClass || !outlines.size) {
      painter.drawOverviewHighlights(context, wires, scale, groupClass, false, matchedNetNames);
      return;
    }
    const batches = new Map();
    for (const wire of wires) {
      const group = outlines.get(wire);
      if (!batches.has(group)) batches.set(group, []);
      batches.get(group).push(wire);
    }
    for (const [group, batch] of batches) painter.drawOverviewHighlights(context, batch, scale, group, Boolean(group), matchedNetNames);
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
    const nodes = new Set(spec.nodeIds.map(id => indexes.nodeById.get(id)).filter(Boolean));
    result = { nodes, wires, pins: new Set(spec.pinIds) };
    resolvedBySelection.set(spec, result);
    return result;
  }

  return Object.freeze({
    draw, hasContent,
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

// A committed view carries sorted scene offsets. Probe them in selection
// order for small highlights, retaining the viewport cache for large groups.
function visibilityCache(items) {
  let positions;
  const views = new WeakMap();
  return (view, indexes, selected) => {
    if (!indexes) return selected;
    const result = [];
    if (!selected.size || !indexes.length) return result;
    if (indexes.length <= selected.size) {
      for (const index of indexes) {
        const item = items[index];
        if (selected.has(item)) result.push(item);
      }
      return result;
    }
    let visible = views.get(view);
    if (!visible && selected.size * (32 - Math.clz32(indexes.length)) < indexes.length) {
      if (!positions) {
        positions = new Map();
        for (let i = 0; i < items.length; i++) positions.set(items[i], i);
      }
      for (const item of selected) if (containsIndex(indexes, positions.get(item))) result.push(item);
      return result;
    }
    if (!visible) {
      visible = new Set();
      for (const index of indexes) visible.add(items[index]);
      views.set(view, visible);
    }
    for (const item of selected) if (visible.has(item)) result.push(item);
    return result;
  };
}

function containsIndex(indexes, target) {
  let low = 0, high = indexes.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (indexes[mid] === target) return true;
    if (indexes[mid] < target) low = mid + 1;
    else high = mid;
  }
  return false;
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
