import { SpatialHashIndex } from "../layout/spatialIndex.js";

const CELL_SIZE = 256;
const PIN_HIT_RADIUS = 8;
const HIT_PRIORITY = { "bus-tap": 0, pin: 1, port: 2, node: 2, wire: 3 };
const indexByScene = new WeakMap();
const geometryByIndex = new WeakMap();

export function getSceneSpatialIndex(scene) {
  if (!indexByScene.has(scene)) indexByScene.set(scene, createSceneSpatialIndex(scene));
  return indexByScene.get(scene);
}

export function createSceneSpatialIndex(scene) {
  const grids = new Map();
  const sceneBox = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
  function insert(record) {
    extendBox(sceneBox, record);
    const tileWidth = gridSize(record.left, record.right), tileHeight = gridSize(record.top, record.bottom);
    let rows = grids.get(tileWidth);
    if (!rows) { rows = new Map(); grids.set(tileWidth, rows); }
    let level = rows.get(tileHeight);
    if (!level) {
      level = createLevel(tileWidth, tileHeight);
      rows.set(tileHeight, level);
    }
    const x = center(record.left, record.right) * level.scaleX, y = center(record.top, record.bottom) * level.scaleY;
    expandLevel(level, record);
    level.grid.insert(record, pointBox(x, y, 0));
  }
  scene.nodes.forEach((node, index) => visitNodeRecords(node, index, insert));
  scene.wireItems.forEach((wire, index) => visitWireRecords(wire, index, insert));
  return makeSceneIndex(scene, { grids, sceneBox });
}

export function prepareAdjustedSceneSpatialIndex(previousScene, scene) {
  if (indexByScene.has(scene)) return indexByScene.get(scene);
  const previous = geometryByIndex.get(indexByScene.get(previousScene));
  if (!previous) return getSceneSpatialIndex(scene);
  const nodes = collectGeometryChanges(previousScene.nodes, scene.nodes, sameNodeGeometry);
  const wires = collectGeometryChanges(previousScene.wireItems, scene.wireItems, sameWireGeometry);
  if (!nodes || !wires) return getSceneSpatialIndex(scene);
  const { grids, sceneBox, updatedBucketCount } = patchGridGeometry(previous, nodes, wires);
  const index = makeSceneIndex(scene, { grids, sceneBox }, { nodes: nodes.positions, wires: wires.positions }, updatedBucketCount);
  indexByScene.set(scene, index);
  return index;
}

function makeSceneIndex(scene, geometry, positions, updatedBucketCount) {
  const { grids, sceneBox } = geometry;
  const levels = [...grids.values()].flatMap(rows => [...rows.values()]);
  let fullViewport;

  function recordIndex(record) {
    if (!positions) return record.index;
    return (record.kind === "wire" ? positions.wires : positions.nodes).get(record.itemId);
  }

  function* candidates(box) {
    // Scale each axis independently to retain narrow rows for long horizontal
    // wires and narrow columns for vertical wires. Each item occupies only
    // its center tile. Expand queries by the level's largest half-extents.
    for (const { grid, scaleX, scaleY, halfWidth, halfHeight } of levels) {
      const centers = { left: box.left * scaleX - halfWidth, right: box.right * scaleX + halfWidth,
        top: box.top * scaleY - halfHeight, bottom: box.bottom * scaleY + halfHeight };
      for (const record of grid.query(centers)) {
        if (boxesIntersect(record, box)) yield record;
      }
    }
  }
  const index = Object.freeze({ queryViewport, hitTestPoint, ...(positions && { updatedBucketCount }) });
  geometryByIndex.set(index, geometry);
  return index;

  function queryViewport(rect, margin = 0) {
    const left = rect?.left ?? rect?.x ?? 0, top = rect?.top ?? rect?.y ?? 0;
    const right = rect?.right ?? left + rect?.width, bottom = rect?.bottom ?? top + rect?.height;
    const box = { left: left - margin, right: right + margin, top: top - margin, bottom: bottom + margin };
    if (validBox(box) && containsBox(box, sceneBox)) {
      fullViewport ??= Object.freeze({ nodeIndexes: Object.freeze(scene.nodes.map((_, index) => index)),
        wireIndexes: Object.freeze(scene.wireItems.map((_, index) => index)) });
      return fullViewport;
    }
    const nodes = new Set(), wires = new Set();
    if (validBox(box)) {
      for (const record of candidates(box)) {
        if (record.start && !segmentIntersectsBox(record.start, record.end, box)) continue;
        (record.kind === "wire" ? wires : nodes).add(recordIndex(record));
      }
    }
    return { nodeIndexes: [...nodes].sort(numeric), wireIndexes: [...wires].sort(numeric) };
  }

  function hitTestPoint(x, y, tolerance = 0) {
    const radius = Math.max(0, tolerance);
    const box = pointBox(x, y, radius);
    if (!validBox(box)) return null;
    let best = null;
    for (const record of candidates(box)) {
      const priority = HIT_PRIORITY[record.kind];
      if (best && priority > best.priority) continue;
      const distance = record.start ? distanceToSegment(x, y, record.start, record.end)
        : record.point ? Math.hypot(x - record.point.x, y - record.point.y) : distanceToBox(x, y, record);
      const limit = record.point ? Math.max(PIN_HIT_RADIUS, radius) : priority <= 2 ? 0 : radius;
      if (distance > limit) continue;
      const index = recordIndex(record);
      if (!best || priority < best.priority || distance < best.distance || (distance === best.distance &&
          (index > best.index || index === best.index && record.slot < best.record.slot))) {
        best = { record, priority, distance, index };
      }
    }
    return best ? semanticHit(scene, best.record, best.index) : null;
  }
}

function visitNodeRecords(node, index, visit) {
  visit(nodeBox(node, node.id, index, node.portName ? "port" : "node", 0));
  for (let slot = 0; slot < node.ports.length; slot++) {
    const point = node.ports[slot];
    if (point.hitEnabled === false) continue;
    visit({ itemId: node.id, index, slot, kind: "pin", point, left: point.x - PIN_HIT_RADIUS,
      right: point.x + PIN_HIT_RADIUS, top: point.y - PIN_HIT_RADIUS, bottom: point.y + PIN_HIT_RADIUS });
  }
  for (let slot = 0; slot < node.busTaps.length; slot++) visit(nodeBox(node.busTaps[slot], node.id, index, "bus-tap", slot));
}

function visitWireRecords(wire, index, visit) {
  for (let slot = 1; slot < wire.points.length; slot++) {
    const start = wire.points[slot - 1], end = wire.points[slot];
    visit({ itemId: wire.id, index, slot, kind: "wire", start, end, left: Math.min(start.x, end.x),
      right: Math.max(start.x, end.x), top: Math.min(start.y, end.y), bottom: Math.max(start.y, end.y) });
  }
}

function collectGeometryChanges(previousItems, items, equal) {
  const previous = new Map();
  for (let index = 0; index < previousItems.length; index++) {
    const id = previousItems[index].id;
    if (id == null || previous.has(id)) return null;
    previous.set(id, index);
  }
  const positions = new Map(), removed = [], added = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (item.id == null || positions.has(item.id)) return null;
    positions.set(item.id, index);
    const oldIndex = previous.get(item.id);
    previous.delete(item.id);
    if (oldIndex === undefined) added.push([item, index]);
    else if (!equal(previousItems[oldIndex], item)) {
      removed.push([previousItems[oldIndex], oldIndex]);
      added.push([item, index]);
    }
  }
  for (const index of previous.values()) removed.push([previousItems[index], index]);
  return { positions, removed, added };
}

function sameNodeGeometry(left, right) {
  return Boolean(left.portName) === Boolean(right.portName) && sameBox(left, right) &&
    sameList(left.ports, right.ports, (a, b) => (a.hitEnabled === false) === (b.hitEnabled === false) && samePoint(a, b)) &&
    sameList(left.busTaps, right.busTaps, sameBox);
}

function sameWireGeometry(left, right) {
  return sameList(left.points, right.points, samePoint);
}

function sameList(left, right, equal) {
  return left === right || left.length === right.length && left.every((item, index) => equal(item, right[index]));
}

function samePoint(left, right) { return left.x === right.x && left.y === right.y; }
function sameBox(left, right) { return samePoint(left, right) && left.width === right.width && left.height === right.height; }

function patchGridGeometry(previous, nodes, wires) {
  const changes = new Map();
  // Retaining the old extent is conservative for the full-viewport shortcut.
  // The actual tiles below determine all hit and partial viewport queries.
  const sceneBox = { ...previous.sceneBox };
  function collect(record, removing) {
    const width = gridSize(record.left, record.right), height = gridSize(record.top, record.bottom);
    const column = Math.floor(center(record.left, record.right) * (CELL_SIZE / width) / CELL_SIZE);
    const row = Math.floor(center(record.top, record.bottom) * (CELL_SIZE / height) / CELL_SIZE);
    const rows = getOrAdd(getOrAdd(getOrAdd(changes, width), height), column);
    let change = rows.get(row);
    if (!change) rows.set(row, change = { nodes: new Set(), wires: new Set(), added: [] });
    if (removing) (record.kind === "wire" ? change.wires : change.nodes).add(record.itemId);
    else {
      extendBox(sceneBox, record);
      change.added.push(record);
    }
  }
  for (const [items, visit] of [[nodes, visitNodeRecords], [wires, visitWireRecords]]) {
    for (const [item, index] of items.removed) visit(item, index, record => collect(record, true));
    for (const [item, index] of items.added) visit(item, index, record => collect(record, false));
  }
  const grids = new Map(previous.grids);
  let updatedBucketCount = 0;
  for (const [width, levelChanges] of changes) {
    const levels = new Map(grids.get(width));
    for (const [height, columns] of levelChanges) {
      const old = levels.get(height);
      const level = createLevel(width, height);
      if (old) {
        level.grid.buckets = new Map(old.grid.buckets);
        level.halfWidth = old.halfWidth;
        level.halfHeight = old.halfHeight;
      }
      for (const [column, rows] of columns) {
        const buckets = new Map(level.grid.buckets.get(column));
        for (const [row, change] of rows) {
          const records = (buckets.get(row) || []).filter(record => !(record.kind === "wire" ? change.wires : change.nodes).has(record.itemId));
          for (const record of change.added) {
            expandLevel(level, record);
            records.push(record);
          }
          if (records.length) buckets.set(row, records);
          else buckets.delete(row);
          updatedBucketCount++;
        }
        if (buckets.size) level.grid.buckets.set(column, buckets);
        else level.grid.buckets.delete(column);
      }
      if (level.grid.buckets.size) levels.set(height, level);
      else levels.delete(height);
    }
    if (levels.size) grids.set(width, levels);
    else grids.delete(width);
  }
  return { grids, sceneBox, updatedBucketCount };
}

function getOrAdd(maps, key) {
  let map = maps.get(key);
  if (!map) maps.set(key, map = new Map());
  return map;
}

function createLevel(width, height) {
  return { grid: new SpatialHashIndex(CELL_SIZE), scaleX: CELL_SIZE / width,
    scaleY: CELL_SIZE / height, halfWidth: 0, halfHeight: 0 };
}

function expandLevel(level, { left, right, top, bottom }) {
  level.halfWidth = Math.max(level.halfWidth, (right / 2 - left / 2) * level.scaleX);
  level.halfHeight = Math.max(level.halfHeight, (bottom / 2 - top / 2) * level.scaleY);
}

function extendBox(extent, { left, right, top, bottom }) {
  extent.left = Math.min(extent.left, left);
  extent.top = Math.min(extent.top, top);
  extent.right = Math.max(extent.right, right);
  extent.bottom = Math.max(extent.bottom, bottom);
}

function center(first, last) { return first / 2 + last / 2; }

function semanticHit(scene, { kind, slot }, index) {
  if (kind === "wire") {
    const wire = scene.wireItems[index];
    return { kind, wireId: wire.id, edgeId: wire.primaryEdgeId || wire.logicalEdgeIds[0],
      netName: wire.selectionNet ?? wire.net, signalSpan: wire.signalSpan };
  }
  const node = scene.nodes[index];
  const hit = { kind, nodeId: node.id };
  if (kind === "pin") {
    const point = node.ports[slot];
    return { ...hit, pinName: point.pinName, terminalId: point.terminalId,
      direction: point.direction, signalSpan: point.signalSpan };
  }
  if (kind === "bus-tap") {
    const tap = node.busTaps[slot];
    return { ...hit, kind: tap.kind || kind, pinName: tap.pinName, netName: tap.netName, signalSpan: tap.signalSpan };
  }
  if (kind === "port") return { ...hit, portName: node.portName, portNet: node.portNet,
    direction: node.portDirection, signalSpan: node.signalSpan };
  return hit;
}

function nodeBox({ x, y, width, height }, itemId, index, kind, slot) {
  return { itemId, index, kind, slot, left: x, right: x + width, top: y, bottom: y + height };
}

function pointBox(x, y, radius) {
  return { left: x - radius, right: x + radius, top: y - radius, bottom: y + radius };
}

function gridSize(first, last) {
  const span = last - first;
  const coordinate = Math.max(Math.abs(first), Math.abs(last));
  const size = Math.max(CELL_SIZE, span, coordinate / (Number.MAX_SAFE_INTEGER / 2));
  return size === CELL_SIZE ? CELL_SIZE : Math.min(Number.MAX_VALUE, 2 ** Math.ceil(Math.log2(size)));
}

function validBox(box) {
  return Number.isFinite(box.left) && Number.isFinite(box.top) &&
    Number.isFinite(box.right) && Number.isFinite(box.bottom) && box.right >= box.left && box.bottom >= box.top;
}

function boxesIntersect(a, b) {
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
}

function containsBox(outer, inner) {
  return outer.left <= inner.left && outer.right >= inner.right && outer.top <= inner.top && outer.bottom >= inner.bottom;
}

function distanceToBox(x, y, box) {
  return Math.hypot(Math.max(box.left - x, 0, x - box.right), Math.max(box.top - y, 0, y - box.bottom));
}

function distanceToSegment(x, y, start, end) {
  const dx = end.x - start.x, dy = end.y - start.y;
  if (dy === 0) return Math.hypot(Math.max(Math.min(start.x, end.x) - x, 0, x - Math.max(start.x, end.x)), y - start.y);
  if (dx === 0) return Math.hypot(x - start.x, Math.max(Math.min(start.y, end.y) - y, 0, y - Math.max(start.y, end.y)));
  const length = Math.hypot(dx, dy), ux = dx / length, uy = dy / length;
  const along = Math.max(0, Math.min(length, (x - start.x) * ux + (y - start.y) * uy));
  return Math.hypot(x - start.x - along * ux, y - start.y - along * uy);
}

function segmentIntersectsBox(start, end, box) {
  if (start.x === end.x || start.y === end.y) return true;
  // Clip a legacy diagonal against the viewport, after its axis-aligned
  // bounds have already passed the grid query.
  const dx = end.x - start.x, dy = end.y - start.y;
  const x1 = (box.left - start.x) / dx, x2 = (box.right - start.x) / dx;
  const y1 = (box.top - start.y) / dy, y2 = (box.bottom - start.y) / dy;
  return Math.max(0, Math.min(x1, x2), Math.min(y1, y2)) <= Math.min(1, Math.max(x1, x2), Math.max(y1, y2));
}

function numeric(a, b) { return a - b; }
