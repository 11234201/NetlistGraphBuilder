import { immutableSnapshot } from "../foundation/immutable_snapshot.js";
import { readonlyCollection } from "../foundation/readonly_collection.js";
import { getScenePresentationBounds } from "./scene_bounds.js";

export const DISPLAY_SCENE_KIND = "display-scene.v1";
const EMPTY_ARRAY = Object.freeze([]);
const indexesByScene = new WeakMap();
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
  const edgeIdLists = new WeakMap();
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
    nodes: yield* snapshot(nodes, 0, (node, i) => createDisplayNode(describeNode(node, i), fieldSnapshots)),
    wireItems: yield* snapshot(wireItems, nodes.length, wire => createDisplayWire(describeWire(wire), fieldSnapshots, edgeIdLists))
  };
  Object.defineProperty(scene, "indexes", { get: () => getDisplaySceneIndexes(scene) });
  return Object.freeze(scene);
}

function displayBounds(value) {
  try { return getScenePresentationBounds(value); }
  catch (cause) { throw Object.assign(sceneError("scene bounds are invalid"), { cause }); }
}

export function getDisplaySceneIndexes(scene) {
  let indexes = indexesByScene.get(scene);
  if (indexes) return indexes;
  let nodeById, wireItemsByNet, wireItemsByEdgeId;
  indexes = Object.freeze({
    get nodeById() { return nodeById ??= readonlyCollection(new Map(scene.nodes.map(node => [node.id, node]))); },
    get wireItemsByNet() { return wireItemsByNet ??= indexWiresByNet(scene.wireItems); },
    get wireItemsByEdgeId() { return wireItemsByEdgeId ??= indexWiresByEdgeId(scene.wireItems); }
  });
  indexesByScene.set(scene, indexes);
  return indexes;
}

function indexWiresByNet(wires) {
  const index = new Map();
  for (const wire of wires) {
    register(index, wire.net, wire);
    if (wire.selectionNet !== wire.net) register(index, wire.selectionNet, wire);
    if (wire.routeSelectionNet !== wire.net && wire.routeSelectionNet !== wire.selectionNet) register(index, wire.routeSelectionNet, wire);
  }
  return freezeIndex(index);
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
