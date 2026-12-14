import { immutableSnapshot } from "../foundation/immutable_snapshot.js";
import { readonlyCollection } from "../foundation/readonly_collection.js";
import { getScenePresentationBounds } from "./scene_bounds.js";

export const DISPLAY_SCENE_KIND = "display-scene.v1";
const EMPTY_ARRAY = Object.freeze([]);
const detachedIndexes = new WeakMap();
const primitiveReaders = new WeakMap();
const primitiveValues = new WeakMap();
const identity = item => item;
const SNAPSHOT_BATCH_SIZE = 64;

export function getDisplayScene(scene) {
  return scene?.kind === DISPLAY_SCENE_KIND ? scene : scene?.readDisplayScene?.() ?? null;
}

export function createDisplayScene(input) {
  return prepareDisplayScene(input, false).next().value;
}

// Keep partial snapshots local to an iterator. A cancelled Canvas mount cannot
// publish incomplete hit geometry to readers or another concurrent mount.
export function* prepareDisplayScene({ bounds, ariaLabel, domainId, layoutProvider, wireCrossingStyle, nodes, wireItems, background,
  describeNode = identity, describeWire = identity } = {}, progressive = true) {
  if (!Array.isArray(nodes) || !Array.isArray(wireItems)) throw sceneError("node and wire arrays are required");
  const fieldSnapshots = new WeakMap();
  const index = createIndexBuilder();
  const total = nodes.length + wireItems.length;
  function* snapshot(items, offset, convert) {
    if (!progressive) return Object.freeze(items.map(convert));
    const result = new Array(items.length);
    for (let i = 0; i < result.length; i++) {
      if (i in items) result[i] = convert(items[i], i);
      if ((i + 1) % SNAPSHOT_BATCH_SIZE === 0) yield { completed: offset + i + 1, total };
    }
    return Object.freeze(result);
  }
  const scene = {
    kind: DISPLAY_SCENE_KIND,
    bounds: Object.freeze(displayBounds(bounds)),
    ariaLabel: String(ariaLabel || "Diagram"),
    domainId: domainId || null,
    layoutProvider: layoutProvider || null,
    wireCrossingStyle: wireCrossingStyle === "junctions" ? "junctions" : "bridges",
    ...(background?.length && { background: immutableSnapshot(background) }),
    nodes: yield* snapshot(nodes, 0, (node, i) => {
      const item = createDisplayNode(describeNode(node, i), fieldSnapshots);
      index.addNode(item);
      return item;
    }),
    wireItems: yield* snapshot(wireItems, nodes.length, wire => index.snapshotWire(wire, describeWire(wire), fieldSnapshots))
  };
  Object.defineProperty(scene, "indexes", { value: index.finish(scene) });
  return Object.freeze(scene);
}

function displayBounds(value) {
  try { return getScenePresentationBounds(value); }
  catch (cause) { throw Object.assign(sceneError("scene bounds are invalid"), { cause }); }
}

export function getDisplaySceneIndexes(scene) {
  // Only detached data snapshots lose the non-enumerable scene indexes.
  if (scene.indexes) return scene.indexes;
  let indexes = detachedIndexes.get(scene);
  if (!indexes) {
    const index = createIndexBuilder();
    for (const node of scene.nodes) index.addNode(node);
    for (const wire of scene.wireItems) index.addWire(wire);
    indexes = index.finish(scene);
    detachedIndexes.set(scene, indexes);
  }
  return indexes;
}

function createIndexBuilder() {
  const nodes = new Map(), nets = new Map(), routesByEdge = new Map();
  const edgeIdLists = new WeakMap(), groups = new Map();
  let route;

  function group(ids, rank = null) {
    const candidate = { rank, wires: [] };
    for (const id of ids) register(routesByEdge, id, candidate);
    return candidate;
  }

  function snapshotWire(source, value, fieldSnapshots) {
    // The first segment carries the route's owner order. A segment can
    // still have implicit IDs missing from that list, so verify membership.
    if (source.routeId && source.routeEdgeIds?.length) {
      route = null;
      if (source.routeEdgeIds.length > 1) {
        const rank = new Map();
        for (const id of source.routeEdgeIds) if (!rank.has(id)) rank.set(id, rank.size);
        route = { id: source.routeId, rank };
      }
    } else if (source.routeId !== route?.id) route = null;
    const ids = value.logicalEdgeIds;
    if (route && ids?.length > 1 && !edgeIdLists.has(ids) && orderedSubset(ids, route.rank)) {
      // Strict ordering also proves uniqueness. Share the frozen snapshot
      // with sharedEdgeIds without building a second set for a long trunk.
      const snapshot = Object.freeze([...ids]);
      edgeIdLists.set(ids, snapshot);
      route.group ??= group(route.rank.keys(), route.rank);
      groups.set(snapshot, route.group);
    }
    const item = createDisplayWire(value, fieldSnapshots, edgeIdLists);
    addWire(item);
    return item;
  }

  function addWire(item) {
    registerWireNets(nets, item);
    const ids = item.logicalEdgeIds;
    if (ids?.length) {
      // Separate segments of one edge often carry distinct [id] arrays.
      // Only multi-owner groups need the identity of the complete list.
      const key = ids.length === 1 ? ids[0] : ids;
      if (!groups.has(key)) groups.set(key, group(ids));
      groups.get(key).wires.push(item);
    }
  }

  return {
    addNode(node) { nodes.set(node.id, node); },
    snapshotWire,
    addWire,
    finish(scene) { return createIndexes(scene, readonlyCollection(nodes), freezeIndex(nets), routesByEdge); }
  };
}

function orderedSubset(ids, rank) {
  let previous = -1;
  for (const id of ids) {
    const position = rank.get(id);
    if (position === undefined || position <= previous) return false;
    previous = position;
  }
  return true;
}

function includesOwner(ids, rank, position) {
  let low = 0, high = ids.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const current = rank.get(ids[middle]);
    if (current === position) return true;
    if (current < position) low = middle + 1;
    else high = middle;
  }
  return false;
}

function hasSelectedOwner(ids, rank, selected) {
  // Both lists are unique subsets of the same route. Large selections can
  // overlap by necessity. For a few pins, probe the ordered trunk instead.
  if (ids.length + selected.size > rank.size) return true;
  if (selected.size * Math.ceil(Math.log2(ids.length + 1)) < ids.length) {
    for (const id of selected) if (includesOwner(ids, rank, rank.get(id))) return true;
    return false;
  }
  return ids.some(id => selected.has(id));
}

function createIndexes(scene, nodeById, wireItemsByNet, routesByEdge) {
  let wireItemsByEdgeId;
  return Object.freeze({
    nodeById, wireItemsByNet,
    get wireItemsByEdgeId() { return wireItemsByEdgeId ??= indexWiresByEdgeId(scene.wireItems); },
    addEdgeWires(wires, edgeIds) {
      if (!edgeIds?.length && !edgeIds?.size) return;
      const selections = new Map();
      for (const id of edgeIds) {
        for (const candidate of routesByEdge.get(id) || EMPTY_ARRAY) {
          if (!selections.has(candidate)) selections.set(candidate, candidate.rank ? new Set() : null);
          selections.get(candidate)?.add(id);
        }
      }
      for (const [candidate, selected] of selections) {
        for (const wire of candidate.wires) {
          if (wires.has(wire)) continue;
          if (!selected || hasSelectedOwner(wire.logicalEdgeIds, candidate.rank, selected)) wires.add(wire);
        }
      }
    }
  });
}

function registerWireNets(index, wire) {
  register(index, wire.net, wire);
  if (wire.selectionNet !== wire.net) register(index, wire.selectionNet, wire);
  if (wire.routeSelectionNet !== wire.net && wire.routeSelectionNet !== wire.selectionNet) register(index, wire.routeSelectionNet, wire);
}

function indexWiresByEdgeId(wires) {
  const index = new Map();
  for (const wire of wires) for (const id of wire.logicalEdgeIds) register(index, id, wire);
  return freezeIndex(index);
}

function register(index, key, value) {
  if (typeof key !== "string" || !key) return;
  const group = index.get(key);
  if (group) group.push(value);
  else index.set(key, [value]);
}

function freezeIndex(index) {
  for (const group of index.values()) Object.freeze(group);
  return readonlyCollection(index);
}

function createDisplayNode(value, fieldSnapshots) {
  const { readSymbolSpec, symbolSpec, ports = EMPTY_ARRAY, busTaps = EMPTY_ARRAY, paintBounds, ...node } = value;
  validateBox(node, `node ${node.id}`);
  snapshotFields(node, fieldSnapshots);
  if (paintBounds !== undefined) node.paintBounds = snapshotPaintBounds(paintBounds, `node ${node.id} paint`);
  node.ports = ports.length ? Object.freeze(ports.map(port => {
    validatePoint(port, `node ${node.id} pin ${port.pinName}`);
    return Object.freeze(snapshotFields({ ...port }, fieldSnapshots));
  })) : EMPTY_ARRAY;
  node.busTaps = busTaps.length ? Object.freeze(busTaps.map(tap => {
    validateBox(tap, `node ${node.id} bus tap ${tap.pinName}`);
    return Object.freeze(snapshotFields({ ...tap }, fieldSnapshots));
  })) : EMPTY_ARRAY;
  lazyPrimitive(node, "symbolSpec", readSymbolSpec, symbolSpec);
  Object.defineProperty(node, "timingBadge", { get: timingBadge });
  return Object.freeze(node);
}

function createDisplayWire(value, fieldSnapshots, edgeIdLists) {
  const { readPaintSpec, paintSpec, points, paintPoints, labelPoint, junctionPoints = EMPTY_ARRAY, bridgeArcs = EMPTY_ARRAY,
    arrowPoints = EMPTY_ARRAY, logicalEdgeIds, sharedEdgeIds, paintBounds, ...wire } = value;
  if (!Array.isArray(points) || points.length < 2) throw sceneError(`wire ${wire.id} requires at least two points`);
  snapshotFields(wire, fieldSnapshots);
  if (paintBounds !== undefined) wire.paintBounds = snapshotPaintBounds(paintBounds, `wire ${wire.id} paint`);
  wire.points = snapshotPoints(points, `wire ${wire.id}`);
  wire.paintPoints = paintPoints ? snapshotPoints(paintPoints, `wire ${wire.id} paint`) : wire.points;
  wire.labelPoint = labelPoint ? snapshotPoint(labelPoint, `wire ${wire.id} label`) : null;
  wire.junctionPoints = snapshotPoints(junctionPoints, `wire ${wire.id} junction`);
  wire.bridgeArcs = snapshotPoints(bridgeArcs, `wire ${wire.id} bridge`);
  wire.arrowPoints = snapshotPoints(arrowPoints, `wire ${wire.id} arrow`);
  wire.logicalEdgeIds = snapshotIds(logicalEdgeIds, edgeIdLists) || Object.freeze([wire.id]);
  wire.sharedEdgeIds = snapshotIds(sharedEdgeIds, edgeIdLists) || EMPTY_ARRAY;
  lazyPrimitive(wire, "paintSpec", readPaintSpec, paintSpec);
  return Object.freeze(wire);
}

function snapshotPaintBounds(value, context) {
  if (!value) return value;
  const bounds = { x: value.x, y: value.y, width: value.width, height: value.height };
  validateBox(bounds, context);
  return Object.freeze(bounds);
}

function snapshotIds(ids, cache) {
  if (!ids) return null;
  if (!cache.has(ids)) cache.set(ids, Object.freeze(Array.isArray(ids) && ids.length === 1 ? [ids[0]] : [...new Set(ids)]));
  return cache.get(ids);
}

function lazyPrimitive(target, name, read, value) {
  if (!read) {
    target[name] = immutableSnapshot(value);
    return;
  }
  primitiveReaders.set(target, read);
  Object.defineProperty(target, name, { get: readPrimitive });
}

function readPrimitive() {
  if (!primitiveValues.has(this)) primitiveValues.set(this, primitiveReaders.get(this)());
  return primitiveValues.get(this);
}

function timingBadge() {
  return this.symbolSpec?.children?.find(primitive => primitive.attributes?.class?.split(" ").includes("timing-badge")) ?? null;
}

function snapshotFields(record, fieldSnapshots) {
  for (const key in record) {
    const value = record[key];
    if (value !== null && typeof value === "object") record[key] = immutableSnapshot(value, null, fieldSnapshots);
  }
  return record;
}

function snapshotPoints(points, context) {
  return points.length ? Object.freeze(points.map(point => snapshotPoint(point, context))) : EMPTY_ARRAY;
}

function snapshotPoint(point, context) {
  validatePoint(point, context);
  return Object.freeze({ x: point.x, y: point.y });
}

function validateBox(box, context) {
  validatePoint(box, context);
  dimension(box.width, `${context} width`);
  dimension(box.height, `${context} height`);
  if (!Number.isFinite(box.x + box.width) || !Number.isFinite(box.y + box.height)) throw sceneError(`invalid ${context} extent`);
}

function validatePoint(point, context) {
  if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) throw sceneError(`invalid ${context} coordinate`);
}

function dimension(value, context) {
  if (!Number.isFinite(value) || value < 0) throw sceneError(`invalid ${context}`);
  return value;
}

function sceneError(message) {
  return Object.assign(new TypeError(`DisplayScene: ${message}`), { code: "render.display-scene-invalid" });
}
