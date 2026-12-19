import { getWireLabelPaintBox } from "./scene_bounds.js";

const CELL_SIZE = 256;
const PIN_HIT_RADIUS = 8;
const BUS_TAP = 0, PIN = 1, PORT = 2, NODE = 3, WIRE = 4;
const HIT_KIND = ["bus-tap", "pin", "port", "node", "wire"];
const HIT_PRIORITY = [0, 1, 2, 2, 3];
const KIND_STRIDE = 8;
const NODE_GEOMETRY = 1, WIRE_GEOMETRY = 2, ALL_GEOMETRY = NODE_GEOMETRY | WIRE_GEOMETRY;
const MAX_STANDARD_GRID_COORDINATE = CELL_SIZE * (Number.MAX_SAFE_INTEGER / 2);
const MAX_INTERIOR_CELL = Math.floor(Number.MAX_SAFE_INTEGER / CELL_SIZE);
const INTERIOR_INSET = 3;
const indexByScene = new WeakMap();
const geometryByIndex = new WeakMap();

export function getSceneSpatialIndex(scene) {
  if (!indexByScene.has(scene)) indexByScene.set(scene, createSceneSpatialIndex(scene));
  return indexByScene.get(scene);
}

export function createSceneSpatialIndex(scene) {
  return makeSceneIndex(scene, compileSceneSpatialGeometry(scene));
}

// Workers send only the sparse grid and packed records. Query methods close
// over the immutable DisplayScene in the receiving realm.
export function restoreSceneSpatialIndex(scene, geometry) {
  indexByScene.set(scene, makeSceneIndex(scene, geometry));
}

export function compileSceneSpatialGeometry(scene) {
  const ordinaryLevel = createLevel(CELL_SIZE, CELL_SIZE);
  const grids = new Map([[CELL_SIZE, new Map([[CELL_SIZE, ordinaryLevel]])]]);
  let sceneLeft = Infinity, sceneTop = Infinity, sceneRight = -Infinity, sceneBottom = -Infinity;
  const { slotStride, capacity } = geometryPlan(scene);
  const numberOfItems = Math.max(scene.nodes.length, scene.wireItems.length);
  const usePackedRecords = Number.isSafeInteger(numberOfItems * slotStride * KIND_STRIDE);
  const useLinkedBuckets = usePackedRecords && capacity < 0xffffffff;
  // Cold buckets store one linked-list head. Entries reference existing scene
  // geometry by packed item/slot/kind, without object or array allocation per tile.
  const base = { slotStride, links: useLinkedBuckets ? new Uint32Array(capacity + 1) : null,
    values: useLinkedBuckets ? new Float64Array(capacity + 1) : null };
  let handle = 0;

  function insert(index, kind, slot, left, right, top, bottom) {
    const record = usePackedRecords ? (index * slotStride + slot) * KIND_STRIDE + kind
      : { index, kind, slot, itemId: (kind === WIRE ? scene.wireItems : scene.nodes)[index].id };
    if (left < sceneLeft) sceneLeft = left;
    if (top < sceneTop) sceneTop = top;
    if (right > sceneRight) sceneRight = right;
    if (bottom > sceneBottom) sceneBottom = bottom;

    const tileWidth = gridSize(left, right), tileHeight = gridSize(top, bottom);
    let level = ordinaryLevel;
    if (tileWidth !== CELL_SIZE || tileHeight !== CELL_SIZE) {
      const rows = getOrAdd(grids, tileWidth);
      level = rows.get(tileHeight);
      if (!level) rows.set(tileHeight, level = createLevel(tileWidth, tileHeight));
    }
    level.categories |= geometryCategory(kind);
    const column = centerCell(left, right, level.scaleX), row = centerCell(top, bottom, level.scaleY);
    const rows = getOrAdd(level.buckets, column);
    const bucket = rows.get(row);
    if (useLinkedBuckets) {
      handle++;
      base.values[handle] = record;
      base.links[handle] = bucket ?? 0;
      rows.set(row, handle);
    } else if (bucket) bucket.push(record);
    else rows.set(row, [record]);
    const halfWidth = (right / 2 - left / 2) * level.scaleX;
    const halfHeight = (bottom / 2 - top / 2) * level.scaleY;
    if (halfWidth > level.halfWidth) level.halfWidth = halfWidth;
    if (halfHeight > level.halfHeight) level.halfHeight = halfHeight;
  }
  for (let index = 0; index < scene.nodes.length; index++) visitNodeRecords(scene.nodes[index], index, insert);
  for (let index = 0; index < scene.wireItems.length; index++) visitWireRecords(scene.wireItems[index], index, insert);
  const sceneBox = { left: sceneLeft, right: sceneRight, top: sceneTop, bottom: sceneBottom };
  return { grids, sceneBox, base };
}

function geometryPlan(scene) {
  let slotStride = 1, capacity = scene.nodes.length;
  for (const node of scene.nodes) {
    slotStride = Math.max(slotStride, node.ports.length, node.busTaps.length);
    capacity += node.ports.length + node.busTaps.length;
  }
  for (const wire of scene.wireItems) {
    slotStride = Math.max(slotStride, wire.points.length);
    // An unroutable legacy edge can reach the Worker before DisplayScene
    // validation. It contributes no segments and must not shrink the buffer.
    capacity += Math.max(0, wire.points.length - 1);
  }
  return { slotStride, capacity };
}

export function prepareAdjustedSceneSpatialIndex(previousScene, scene) {
  if (indexByScene.has(scene)) return indexByScene.get(scene);
  const previous = geometryByIndex.get(indexByScene.get(previousScene));
  if (!previous) return getSceneSpatialIndex(scene);
  const nodes = collectGeometryChanges(previousScene.nodes, scene.nodes, sameNodeGeometry);
  const wires = collectGeometryChanges(previousScene.wireItems, scene.wireItems, sameWireGeometry);
  if (!nodes || !wires) return getSceneSpatialIndex(scene);
  // A fresh index uses direct positions. Keep the original IDs only when
  // adjusting a scene can reorder those positions.
  const base = previous.base.nodeIds ? previous.base : {
    ...previous.base, nodeIds: previousScene.nodes.map(node => node.id), wireIds: previousScene.wireItems.map(wire => wire.id)
  };
  const { grids, sceneBox, updatedBucketCount } = patchGridGeometry(previous, base, nodes, wires);
  const index = makeSceneIndex(scene, { grids, sceneBox, base }, { nodes: nodes.positions, wires: wires.positions }, updatedBucketCount);
  indexByScene.set(scene, index);
  return index;
}

function makeSceneIndex(scene, geometry, positions, updatedBucketCount) {
  const { grids, sceneBox, base } = geometry;
  const levels = [...grids.values()].flatMap(rows => [...rows.values()]);
  const recordStride = KIND_STRIDE * base.slotStride;
  let fullViewport, availableMarks;

  function recordIndex(record, kind) {
    if (!positions) return typeof record === "number" ? Math.floor(record / recordStride) : record.index;
    const id = itemIdentity(base, record, kind);
    return (kind === WIRE ? positions.wires : positions.nodes).get(id);
  }

  function visitCandidates(box, category, visit) {
    // Every center entry belongs to a single bucket. Keep the sparse-grid
    // ranges, without constructing query result sets for already unique items.
    for (const { buckets, scaleX, scaleY, halfWidth, halfHeight, categories } of levels) {
      if (!(categories & category)) continue;
      const firstColumn = Math.floor((box.left * scaleX - halfWidth) / CELL_SIZE);
      const lastColumn = Math.floor((box.right * scaleX + halfWidth) / CELL_SIZE);
      const firstRow = Math.floor((box.top * scaleY - halfHeight) / CELL_SIZE);
      const lastRow = Math.floor((box.bottom * scaleY + halfHeight) / CELL_SIZE);
      // Candidate cells already include the level's maximum half extents.
      // Skip the boundary cell, one cell for both half extents and one for
      // rounding. Then even the union of a segment and a distant label fits
      // inside the viewport. Extreme coordinates and all hits stay exact.
      const interior = category === ALL_GEOMETRY && halfWidth <= CELL_SIZE / 2 && halfHeight <= CELL_SIZE / 2 &&
        firstColumn >= -MAX_INTERIOR_CELL && lastColumn <= MAX_INTERIOR_CELL &&
        firstRow >= -MAX_INTERIOR_CELL && lastRow <= MAX_INTERIOR_CELL;
      const columnSpan = lastColumn - firstColumn + 1;
      if (columnSpan <= buckets.size * 2) {
        for (let offset = 0; offset < columnSpan; offset++) {
          const rows = buckets.get(firstColumn + offset);
          if (rows) visitRows(rows, firstRow, lastRow, base, visit,
            interior && offset >= INTERIOR_INSET && offset < columnSpan - INTERIOR_INSET);
        }
      } else {
        for (const [column, rows] of buckets) {
          if (column >= firstColumn && column <= lastColumn) visitRows(rows, firstRow, lastRow, base, visit,
            interior && column >= firstColumn + INTERIOR_INSET && column <= lastColumn - INTERIOR_INSET);
        }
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
    if (!validBox(box)) return { nodeIndexes: [], wireIndexes: [] };
    if (containsBox(box, sceneBox)) {
      fullViewport ??= Object.freeze({ nodeIndexes: Object.freeze(scene.nodes.map((_, index) => index)),
        wireIndexes: Object.freeze(scene.wireItems.map((_, index) => index)) });
      return fullViewport;
    }
    // Keep one scratch pair per index, outside the transferable geometry. A
    // nested query (e.g. from a lazy scene reader) cannot reuse active marks.
    const marks = availableMarks ?? viewportMarks(scene.nodes.length, scene.wireItems.length);
    availableMarks = null;
    const nodeBlocks = [], wireBlocks = [];
    const stamp = advanceViewportStamp(marks);
    try {
      visitCandidates(box, ALL_GEOMETRY, (record, interior) => {
        const packed = typeof record === "number";
        const kind = packed ? record & (KIND_STRIDE - 1) : record.kind;
        const index = recordIndex(record, kind);
        const seen = kind === WIRE ? marks.wires : marks.nodes;
        const bits = kind === WIRE ? marks.wireBits : marks.nodeBits;
        const block = index >>> 5, mask = 1 << (index & 31);
        const used = seen[block] === stamp;
        if (!interior) {
          if (used && (bits[block] & mask)) return;
          const slot = packed ? Math.floor(record / KIND_STRIDE) % base.slotStride : record.slot;
          if (kind === WIRE) {
            const wire = scene.wireItems[index], points = wire.points, start = points[slot - 1], end = points[slot];
            const paint = slot === 1 && wirePaintBounds(wire);
            if (!(paint && boxBoundsOverlap(paint, box) ||
                segmentBoundsOverlap(start, end, box) && segmentIntersectsBox(start, end, box))) return;
          } else if (!nodeBoundsOverlap(scene.nodes[index], kind, slot, box)) return;
        }
        if (used) bits[block] |= mask;
        else {
          (kind === WIRE ? wireBlocks : nodeBlocks).push(block);
          seen[block] = stamp;
          bits[block] = mask;
        }
      });
      return { nodeIndexes: orderedIndexes(nodeBlocks, marks.nodeBits), wireIndexes: orderedIndexes(wireBlocks, marks.wireBits) };
    } finally {
      availableMarks = marks;
    }
  }

  function hitTestPoint(x, y, tolerance = 0, hitWireLabel) {
    const radius = Math.max(0, tolerance);
    const box = pointBox(x, y, radius);
    if (!validBox(box)) return null;
    // Bus leads use node geometry priority even when their semantic hit is a wire.
    const best = findHit(NODE_GEOMETRY) || findHit(WIRE_GEOMETRY);
    return best?.labelHit || (best ? semanticHit(scene, HIT_KIND[best.kind], best.slot, best.index) : null);

    function findHit(category) {
      let best = null;
      visitCandidates(box, category, record => {
        const packed = typeof record === "number";
        const kind = packed ? record % KIND_STRIDE : record.kind;
        if (geometryCategory(kind) !== category) return;
        const priority = HIT_PRIORITY[kind];
        if (best && priority > best.priority) return;
        const index = recordIndex(record, kind);
        const slot = packed ? Math.floor(record / KIND_STRIDE) % base.slotStride : record.slot;
        let distance = 0;
        if (kind === WIRE) {
          const wire = scene.wireItems[index];
          // The first segment's indexed paint bounds include the label. Only
          // a click inside its conservative text box needs a font measurement.
          if (slot === 1 && hitWireLabel && (!best?.labelHit || index > best.index)) {
            const label = getWireLabelPaintBox(wire);
            if (label && x >= label.left && x <= label.right && y >= label.top && y <= label.bottom) {
              const labelHit = hitWireLabel(wire, x, y);
              if (labelHit) best = { index, priority, labelHit };
            }
          }
          if (best?.labelHit) return;
          const points = wire.points, start = points[slot - 1], end = points[slot];
          if (!segmentBoundsOverlap(start, end, box)) return;
          distance = distanceToSegment(x, y, start, end);
          if (distance > radius) return;
        } else if (kind === PIN) {
          const point = scene.nodes[index].ports[slot];
          if (!pinBoundsOverlap(point, box)) return;
          distance = Math.hypot(x - point.x, y - point.y);
          if (distance > Math.max(PIN_HIT_RADIUS, radius)) return;
        } else {
          const node = scene.nodes[index];
          const shape = kind === BUS_TAP ? node.busTaps[slot] : node;
          if (x < shape.x || y < shape.y || x > shape.x + shape.width || y > shape.y + shape.height) return;
        }
        if (!best || priority < best.priority || distance < best.distance ||
            (distance === best.distance && (index > best.index || index === best.index && slot < best.slot))) {
          best = { kind, slot, priority, distance, index };
        }
      });
      return best;
    }
  }
}

// Use one generation and one mask per 32 scene entries. Only touched blocks
// need sorting, even when a small viewport intersects widely scattered IDs.
function viewportMarks(nodes, wires) {
  const nodeBlocks = Math.ceil(nodes / 32), wireBlocks = Math.ceil(wires / 32);
  return { stamp: 0, nodes: new Uint32Array(nodeBlocks), wires: new Uint32Array(wireBlocks),
    nodeBits: new Uint32Array(nodeBlocks), wireBits: new Uint32Array(wireBlocks) };
}

function orderedIndexes(blocks, bits) {
  const indexes = [];
  blocks.sort(numeric);
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i], end = block * 32 + 31;
    // Pop the lowest set bit each time, including bit 31 of a full word.
    for (let word = bits[block] | 0; word; word &= word - 1) {
      indexes.push(end - Math.clz32(word & -word));
    }
  }
  return indexes;
}

export function advanceViewportStamp(marks) {
  if (marks.stamp === 0xffffffff) {
    marks.nodes.fill(0);
    marks.wires.fill(0);
    marks.stamp = 0;
  }
  return ++marks.stamp;
}

function visitBucket(bucket, base, visit, interior) {
  if (typeof bucket === "number") {
    const { values, links } = base;
    for (let handle = bucket; handle; handle = links[handle]) visit(values[handle], interior);
  } else if (bucket) {
    // Adjusted tiles can contain both packed and explicit records.
    for (let i = 0; i < bucket.length; i++) visit(bucket[i], interior);
  }
}

function visitRows(rows, first, last, base, visit, interiorColumn) {
  const span = last - first + 1;
  if (span <= rows.size * 2) {
    for (let offset = 0; offset < span; offset++) {
      const bucket = rows.get(first + offset);
      if (bucket) visitBucket(bucket, base, visit,
        interiorColumn && offset >= INTERIOR_INSET && offset < span - INTERIOR_INSET);
    }
  } else {
    for (const [row, bucket] of rows) {
      if (row >= first && row <= last) visitBucket(bucket, base, visit,
        interiorColumn && row >= first + INTERIOR_INSET && row <= last - INTERIOR_INSET);
    }
  }
}

function visitNodeRecords(node, index, visit) {
  const box = node.paintBounds || node;
  visit(index, node.portName ? PORT : NODE, 0, box.x, box.x + box.width, box.y, box.y + box.height);
  for (let slot = 0; slot < node.ports.length; slot++) {
    const point = node.ports[slot];
    if (point.hitEnabled === false) continue;
    visit(index, PIN, slot, point.x - PIN_HIT_RADIUS, point.x + PIN_HIT_RADIUS,
      point.y - PIN_HIT_RADIUS, point.y + PIN_HIT_RADIUS);
  }
  for (let slot = 0; slot < node.busTaps.length; slot++) {
    const tap = node.busTaps[slot];
    visit(index, BUS_TAP, slot, tap.x, tap.x + tap.width, tap.y, tap.y + tap.height);
  }
}

// Legacy scenes without committed paint bounds can still display wire labels.
function wirePaintBounds(wire) {
  if (wire.paintBounds) return wire.paintBounds;
  const box = getWireLabelPaintBox(wire);
  return box && { x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top };
}

function visitWireRecords(wire, index, visit) {
  for (let slot = 1; slot < wire.points.length; slot++) {
    const start = wire.points[slot - 1], end = wire.points[slot];
    const paint = slot === 1 ? wirePaintBounds(wire) : null;
    visit(index, WIRE, slot, Math.min(start.x, end.x, paint?.x ?? Infinity), Math.max(start.x, end.x, paint ? paint.x + paint.width : -Infinity),
      Math.min(start.y, end.y, paint?.y ?? Infinity), Math.max(start.y, end.y, paint ? paint.y + paint.height : -Infinity));
  }
}

function itemIdentity(base, record, kind) {
  if (typeof record !== "number") return record.itemId;
  return (kind === WIRE ? base.wireIds : base.nodeIds)[Math.floor(record / (KIND_STRIDE * base.slotStride))];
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
    samePaintBounds(left.paintBounds, right.paintBounds) &&
    sameList(left.ports, right.ports, (a, b) => (a.hitEnabled === false) === (b.hitEnabled === false) && samePoint(a, b)) &&
    sameList(left.busTaps, right.busTaps, sameBox);
}

function sameWireGeometry(left, right) {
  return samePaintBounds(wirePaintBounds(left), wirePaintBounds(right)) && sameList(left.points, right.points, samePoint);
}

function samePaintBounds(left, right) { return left === right || Boolean(left && right && sameBox(left, right)); }

function sameList(left, right, equal) {
  return left === right || left.length === right.length && left.every((item, index) => equal(item, right[index]));
}

function samePoint(left, right) { return left.x === right.x && left.y === right.y; }
function sameBox(left, right) { return samePoint(left, right) && left.width === right.width && left.height === right.height; }

function patchGridGeometry(previous, base, nodes, wires) {
  const changes = new Map();
  // Retaining the old extent is conservative for the full-viewport shortcut.
  // The actual tiles below determine all hit and partial viewport queries.
  const sceneBox = { ...previous.sceneBox };
  function collect(record, removing) {
    const width = gridSize(record.left, record.right), height = gridSize(record.top, record.bottom);
    const column = centerCell(record.left, record.right, CELL_SIZE / width);
    const row = centerCell(record.top, record.bottom, CELL_SIZE / height);
    const rows = getOrAdd(getOrAdd(getOrAdd(changes, width), height), column);
    let change = rows.get(row);
    if (!change) rows.set(row, change = { nodes: new Set(), wires: new Set(), added: [] });
    if (removing) (record.kind === WIRE ? change.wires : change.nodes).add(record.itemId);
    else {
      extendBox(sceneBox, record);
      change.added.push(record);
    }
  }
  for (const [items, visit] of [[nodes, visitNodeRecords], [wires, visitWireRecords]]) {
    const collectChange = (entries, removing) => {
      for (const [item, index] of entries) {
        visit(item, index, (_, kind, slot, left, right, top, bottom) =>
          collect({ itemId: item.id, index, kind, slot, left, right, top, bottom }, removing));
      }
    };
    collectChange(items.removed, true);
    collectChange(items.added, false);
  }
  const grids = new Map(previous.grids);
  let updatedBucketCount = 0;
  for (const [width, levelChanges] of changes) {
    const levels = new Map(grids.get(width));
    for (const [height, columns] of levelChanges) {
      const old = levels.get(height);
      const level = createLevel(width, height);
      if (old) {
        level.buckets = new Map(old.buckets);
        level.halfWidth = old.halfWidth;
        level.halfHeight = old.halfHeight;
        level.categories = old.categories;
      }
      for (const [column, rows] of columns) {
        const buckets = new Map(level.buckets.get(column));
        for (const [row, change] of rows) {
          const records = [];
          visitBucket(buckets.get(row), base, record => {
            const kind = typeof record === "number" ? record % KIND_STRIDE : record.kind;
            const removed = kind === WIRE ? change.wires : change.nodes;
            if (!removed.has(itemIdentity(base, record, kind))) records.push(record);
          });
          for (const record of change.added) {
            expandLevel(level, record);
            level.categories |= geometryCategory(record.kind);
            records.push(record);
          }
          if (records.length) buckets.set(row, records);
          else buckets.delete(row);
          updatedBucketCount++;
        }
        if (buckets.size) level.buckets.set(column, buckets);
        else level.buckets.delete(column);
      }
      if (level.buckets.size) levels.set(height, level);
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
  return { buckets: new Map(), scaleX: CELL_SIZE / width,
    scaleY: CELL_SIZE / height, halfWidth: 0, halfHeight: 0, categories: 0 };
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

function geometryCategory(kind) { return kind === WIRE ? WIRE_GEOMETRY : NODE_GEOMETRY; }

function centerCell(first, last, scale) {
  return Math.floor((first / 2 + last / 2) * scale / CELL_SIZE);
}

function semanticHit(scene, kind, slot, index) {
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

function pointBox(x, y, radius) {
  return { left: x - radius, right: x + radius, top: y - radius, bottom: y + radius };
}

function gridSize(first, last) {
  const span = last - first;
  if (span <= CELL_SIZE && first >= -MAX_STANDARD_GRID_COORDINATE && last <= MAX_STANDARD_GRID_COORDINATE) return CELL_SIZE;
  const coordinate = Math.max(Math.abs(first), Math.abs(last));
  const size = Math.max(CELL_SIZE, span, coordinate / (Number.MAX_SAFE_INTEGER / 2));
  return size === CELL_SIZE ? CELL_SIZE : Math.min(Number.MAX_VALUE, 2 ** Math.ceil(Math.log2(size)));
}

function validBox(box) {
  return Number.isFinite(box.left) && Number.isFinite(box.top) &&
    Number.isFinite(box.right) && Number.isFinite(box.bottom) && box.right >= box.left && box.bottom >= box.top;
}

function containsBox(outer, inner) {
  return outer.left <= inner.left && outer.right >= inner.right && outer.top <= inner.top && outer.bottom >= inner.bottom;
}

function nodeBoundsOverlap(node, kind, slot, box) {
  if (kind === PIN) return pinBoundsOverlap(node.ports[slot], box);
  return boxBoundsOverlap(kind === BUS_TAP ? node.busTaps[slot] : node.paintBounds || node, box);
}

function boxBoundsOverlap(shape, box) {
  return boundsOverlap(shape.x, shape.x + shape.width, shape.y, shape.y + shape.height, box);
}

function pinBoundsOverlap({ x, y }, box) {
  return boundsOverlap(x - PIN_HIT_RADIUS, x + PIN_HIT_RADIUS, y - PIN_HIT_RADIUS, y + PIN_HIT_RADIUS, box);
}

function segmentBoundsOverlap(start, end, box) {
  return boundsOverlap(Math.min(start.x, end.x), Math.max(start.x, end.x),
    Math.min(start.y, end.y), Math.max(start.y, end.y), box);
}

function boundsOverlap(left, right, top, bottom, box) {
  return left <= box.right && right >= box.left && top <= box.bottom && bottom >= box.top;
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
