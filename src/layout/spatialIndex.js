import { boxesIntersect, collectAxisSegments, indexAxisBuckets } from "./axis_interval_index.js";

// Opt-in caches do not add construction work to ordinary index consumers.
const foreignBucketCaches = new WeakMap();

export class SpatialHashIndex {
  constructor(cellSize = 128) {
    this.cellSize = Math.max(16, Number(cellSize) || 128);
    this.buckets = new Map();
  }

  insert(item, box) {
    const range = getCellRange(box, this.cellSize);
    for (let column = range.minColumn; column <= range.maxColumn; column += 1) {
      let rows = this.buckets.get(column);
      if (!rows) {
        rows = new Map();
        this.buckets.set(column, rows);
      }
      for (let row = range.minRow; row <= range.maxRow; row += 1) {
        if (!rows.has(row)) rows.set(row, []);
        rows.get(row).push(item);
      }
    }
    return item;
  }

  query(box) {
    const range = getCellRange(box, this.cellSize);
    if (!this.buckets.size) return [];
    if (range.minColumn === range.maxColumn && range.minRow === range.maxRow) {
      const bucket = this.buckets.get(range.minColumn)?.get(range.minRow);
      if (!bucket || bucket.length === 0) return [];
      return bucket.length === 1 ? bucket.slice() : [...new Set(bucket)];
    }

    const found = new Set();
    const rowSpan = range.maxRow - range.minRow + 1;
    const columnSpan = range.maxColumn - range.minColumn + 1;
    if (columnSpan <= this.buckets.size * 2) {
      for (let column = range.minColumn; column <= range.maxColumn; column += 1) {
        collectHashRows(this.buckets.get(column), range, rowSpan, found);
      }
    } else {
      for (const [column, rows] of this.buckets) {
        if (column < range.minColumn || column > range.maxColumn) continue;
        collectHashRows(rows, range, rowSpan, found);
      }
    }
    return [...found];
  }
}

function collectHashRows(rows, range, rowSpan, found) {
  if (!rows) return;
  if (rowSpan <= rows.size * 2) {
    for (let row = range.minRow; row <= range.maxRow; row++) {
      const items = rows.get(row);
      if (items) for (const item of items) found.add(item);
    }
    return;
  }
  for (const [row, items] of rows) {
    if (row < range.minRow || row > range.maxRow) continue;
    for (const item of items) found.add(item);
  }
}

// Initial label placement owns its buckets for one pass. Dynamic owners,
// tombstones and replacements stay on RouteSegmentIndex and share no cache.
export function createStaticRouteSegmentIndex(segments, { measure = false } = {}) {
  const otherIndex = new SpatialHashIndex();
  const { cellSize } = otherIndex;
  const horizontalBuckets = new Map(), verticalBuckets = new Map();
  const buckets = { horizontalBuckets, verticalBuckets, otherIndex, cellSize };
  let ordinal = 0;
  for (const segment of segments) {
    const box = segmentBox(segment);
    getCellRange(box, cellSize);
    insertRouteBucket(buckets, { segment, box, ordinal: ordinal++ });
  }
  const metrics = measure ? { indexedRecords: 0, buildComparisons: 0, builtNodes: 0,
    visitedNodes: 0, examinedRecords: 0, axisHits: 0 } : null;
  indexAxisBuckets(horizontalBuckets, "left", metrics);
  indexAxisBuckets(verticalBuckets, "top", metrics);
  return {
    get metrics() { return metrics && { ...metrics }; },
    queryBox(box) {
      const range = getCellRange(box, cellSize);
      const result = [];
      const collect = bucket => {
        collectAxisSegments(bucket, box, result, metrics);
        return false;
      };
      visitAxisBuckets(horizontalBuckets, range.minRow, range.maxRow, collect, true);
      visitAxisBuckets(verticalBuckets, range.minColumn, range.maxColumn, collect, true);
      if (metrics) metrics.axisHits += result.length;
      for (const record of otherIndex.query(box)) {
        if (boxesIntersect(record.box, box)) result.push(record.segment);
      }
      return result;
    }
  };
}

export class RouteSegmentIndex {
  constructor(segments = [], cellSize = 128) {
    this.items = [];
    this.inactiveSegments = new Set();
    this.geometryKeys = new Set();
    this.duplicateInsertions = 0;
    this.ownerReplacements = 0;
    this.ownerRemovals = 0;
    this.cellSize = Math.max(16, Number(cellSize) || 128);
    this.horizontalBuckets = new Map();
    this.verticalBuckets = new Map();
    this.otherIndex = new SpatialHashIndex(this.cellSize);
    // A whole graph can exceed the engine's function-argument limit.
    appendRouteRecords(this, segments);
  }

  push(...segments) {
    return appendRouteRecords(this, segments);
  }

  pushUnique(...segments) {
    return appendUniqueRouteRecords(this, prepareRouteRecords(segments, this.cellSize));
  }

  removeOwner(owner) {
    const removed = this.items.filter((segment) =>
      (segment?.physicalOwner ?? segment?.netGroupKey ?? segment?.net) === owner);
    if (removed.length === 0) return this.items.length;
    for (const segment of removed) {
      this.inactiveSegments.add(segment);
      this.geometryKeys.delete(routeSegmentGeometryKey(segment));
    }
    this.items = this.items.filter((segment) => !this.inactiveSegments.has(segment));
    this.ownerRemovals += 1;
    return this.items.length;
  }

  replaceOwner(owner, segments = []) {
    // Validate the replacement before removing the last valid owner geometry.
    const prepared = prepareRouteRecords(segments.map(segment => ({ ...segment, physicalOwner: owner })), this.cellSize);
    this.ownerReplacements += 1;
    this.removeOwner(owner);
    if (this.inactiveSegments.size > Math.max(64, this.items.length)) this.compact();
    appendUniqueRouteRecords(this, prepared);
    return this.items.length;
  }

  compact() {
    const current = [...this.items];
    this.rebuild(current);
    return this.items.length;
  }

  get metrics() {
    return {
      uniqueSegments: this.items.length,
      duplicateInsertions: this.duplicateInsertions,
      ownerReplacements: this.ownerReplacements,
      ownerRemovals: this.ownerRemovals
    };
  }

  rebuild(segments = []) {
    const next = new RouteSegmentIndex(segments, this.cellSize);
    foreignBucketCaches.delete(this);
    this.items = next.items;
    this.inactiveSegments = next.inactiveSegments;
    this.geometryKeys = next.geometryKeys;
    this.horizontalBuckets = next.horizontalBuckets;
    this.verticalBuckets = next.verticalBuckets;
    this.otherIndex = next.otherIndex;
    this.duplicateInsertions += next.duplicateInsertions;
    return this.items.length;
  }

  querySegment(segment, padding = 0) {
    return this.queryBox(segmentBox(segment, padding));
  }

  queryVerticalSegment(segment, padding = 0) {
    const box = segmentBox(segment, padding);
    const range = getCellRange(box, this.cellSize, false);
    const found = new Set();
    queryAxisBuckets(
      this.verticalBuckets,
      range.minColumn,
      range.maxColumn,
      box,
      found
    );
    return [...found]
      .filter((record) => !this.inactiveSegments.has(record.segment))
      .map((record) => record.segment);
  }

  queryHorizontalSegment(segment, padding = 0) {
    const box = segmentBox(segment, padding);
    const range = getCellRange(box, this.cellSize, false);
    const found = new Set();
    queryAxisBuckets(
      this.horizontalBuckets,
      range.minRow,
      range.maxRow,
      box,
      found
    );
    return [...found]
      .filter((record) => !this.inactiveSegments.has(record.segment))
      .map((record) => record.segment);
  }

  queryBox(box) {
    const range = getCellRange(box, this.cellSize);
    const found = new Set();
    queryAxisBuckets(
      this.horizontalBuckets,
      range.minRow,
      range.maxRow,
      box,
      found
    );
    queryAxisBuckets(
      this.verticalBuckets,
      range.minColumn,
      range.maxColumn,
      box,
      found
    );
    for (const record of this.otherIndex.query(box)) {
      if (boxesIntersect(record.box, box)) found.add(record);
    }
    return [...found]
      .filter((record) => !this.inactiveSegments.has(record.segment))
      .map((record) => record.segment);
  }

  countBox(box, predicate, maximum = Infinity) {
    const range = getCellRange(box, this.cellSize);
    let count = 0;
    const visit = (segment) => {
      if (this.inactiveSegments.has(segment)) return false;
      if (!predicate(segment)) return false;
      count += 1;
      return count >= maximum;
    };
    if (someAxisBuckets(
      this.horizontalBuckets,
      range.minRow,
      range.maxRow,
      box,
      visit
    )) return count;
    if (someAxisBuckets(
      this.verticalBuckets,
      range.minColumn,
      range.maxColumn,
      box,
      visit
    )) return count;
    for (const record of this.otherIndex.query(box)) {
      if (boxesIntersect(record.box, box) && visit(record.segment)) break;
    }
    return count;
  }

  // Same candidate geometry as the ordinary queries, excluding one exact net
  // identity before materialization. Frozen own data keys alone are grouped.
  queryHorizontalForeignSegment(segment, padding, netGroupKey) {
    return queryForeignAxis(this, this.horizontalBuckets, segmentBox(segment, padding), "y", netGroupKey);
  }

  queryVerticalForeignSegment(segment, padding, netGroupKey) {
    return queryForeignAxis(this, this.verticalBuckets, segmentBox(segment, padding), "x", netGroupKey);
  }

  // Predicates must be pure; group traversal can differ from record order.
  // Counts, duplicate insertions and maximum/early-stop semantics are retained.
  countForeignBox(box, netGroupKey, predicate, maximum = Infinity) {
    const range = getCellRange(box, this.cellSize);
    let count = 0;
    const visit = (record) => {
      if (this.inactiveSegments.has(record.segment) || record.segment.netGroupKey === netGroupKey
        || !predicate(record.segment)) return false;
      count++;
      return count >= maximum;
    };
    for (const [buckets, axis] of [[this.horizontalBuckets, "y"], [this.verticalBuckets, "x"]]) {
      const minimum = axis === "x" ? range.minColumn : range.minRow;
      const maximumBucket = axis === "x" ? range.maxColumn : range.maxRow;
      if (visitAxisBuckets(buckets, minimum, maximumBucket, (records) =>
        visitForeignRecords(this, records, box, netGroupKey, visit))) return count;
    }
    for (const record of this.otherIndex.query(box)) {
      if (boxesIntersect(record.box, box) && visit(record)) break;
    }
    return count;
  }

  countVerticalSegment(segment, padding, predicate, maximum = Infinity) {
    return countAxisMatches(
      this.verticalBuckets,
      segmentBox(segment, padding),
      "x",
      this.cellSize,
      this.inactiveSegments,
      predicate,
      maximum
    );
  }

  countHorizontalSegment(segment, padding, predicate, maximum = Infinity) {
    return countAxisMatches(
      this.horizontalBuckets,
      segmentBox(segment, padding),
      "y",
      this.cellSize,
      this.inactiveSegments,
      predicate,
      maximum
    );
  }

  [Symbol.iterator]() {
    return this.items[Symbol.iterator]();
  }

  get length() {
    return this.items.length;
  }
}

export class NodeSpatialIndex extends SpatialHashIndex {
  constructor(nodes = [], cellSize = 128) {
    super(cellSize);
    this.horizontalBuckets = new Map();
    this.verticalBuckets = new Map();
    for (const node of nodes) this.insertNode(node);
  }

  insertNode(node) {
    if (!Number.isFinite(node?.x) || !Number.isFinite(node?.y) || !Number.isFinite(node?.width) || !Number.isFinite(node?.height)) {
      throw invalidIndexRange("invalid-index-box-or-cell-size");
    }
    const box = {
      left: node.x,
      right: node.x + node.width,
      top: node.y,
      bottom: node.y + node.height
    };
    super.insert(node, box);
    const record = { segment: node, box };
    insertRecordRange(
      this.verticalBuckets,
      Math.floor(box.left / this.cellSize),
      Math.floor(box.right / this.cellSize),
      record
    );
    insertRecordRange(
      this.horizontalBuckets,
      Math.floor(box.top / this.cellSize),
      Math.floor(box.bottom / this.cellSize),
      record
    );
    return node;
  }

  queryVerticalSegment(segment, padding = 0) {
    return queryNodeAxis(
      this.verticalBuckets,
      segmentBox(segment, padding),
      "x",
      this.cellSize
    );
  }

  queryHorizontalSegment(segment, padding = 0) {
    return queryNodeAxis(
      this.horizontalBuckets,
      segmentBox(segment, padding),
      "y",
      this.cellSize
    );
  }
}

function countAxisMatches(buckets, box, axis, cellSize, inactiveSegments, predicate, maximum) {
  const range = getCellRange(box, cellSize);
  let count = 0;
  const minimum = axis === "x" ? range.minColumn : range.minRow;
  const maximumBucket = axis === "x" ? range.maxColumn : range.maxRow;
  someAxisBuckets(buckets, minimum, maximumBucket, box, (segment) => {
    if (inactiveSegments.has(segment) || !predicate(segment)) return false;
    count += 1;
    return count >= maximum;
  });
  return count;
}

function appendRouteRecords(index, segments) {
  for (const segment of segments) {
    const record = { segment, box: segmentBox(segment) };
    getCellRange(record.box, index.cellSize);
    const geometryKey = routeSegmentGeometryKey(segment);
    if (index.geometryKeys.has(geometryKey)) index.duplicateInsertions += 1;
    appendRouteRecord(index, record, geometryKey);
  }
  return index.items.length;
}

function prepareRouteRecords(segments, cellSize) {
  const records = [], keys = [];
  for (const segment of segments) {
    const record = { segment, box: segmentBox(segment) };
    getCellRange(record.box, cellSize);
    records.push(record);
    keys.push(routeSegmentGeometryKey(segment));
  }
  return { records, keys };
}

function appendUniqueRouteRecords(index, { records, keys }) {
  for (let position = 0; position < records.length; position++) {
    const key = keys[position];
    if (index.geometryKeys.has(key)) { index.duplicateInsertions++; continue; }
    appendRouteRecord(index, records[position], key);
  }
  return index.items.length;
}

function appendRouteRecord(index, record, geometryKey) {
  const { segment } = record;
  index.inactiveSegments.delete(segment);
  index.items.push(segment);
  index.geometryKeys.add(geometryKey);
  insertRouteBucket(index, record);
}

function insertRouteBucket(index, record) {
  const { segment } = record;
  const dx = Math.abs(segment.end.x - segment.start.x);
  const dy = Math.abs(segment.end.y - segment.start.y);
  if (dy < 0.5) insertAxisBucket(index.horizontalBuckets, Math.floor(segment.start.y / index.cellSize), record);
  else if (dx < 0.5) insertAxisBucket(index.verticalBuckets, Math.floor(segment.start.x / index.cellSize), record);
  else index.otherIndex.insert(record, record.box);
}

function insertAxisBucket(buckets, key, record) {
  if (!buckets.has(key)) buckets.set(key, []);
  buckets.get(key).push(record);
}

function routeSegmentGeometryKey(segment) {
  const start = `${Number(segment?.start?.x) || 0},${Number(segment?.start?.y) || 0}`;
  const end = `${Number(segment?.end?.x) || 0},${Number(segment?.end?.y) || 0}`;
  const geometry = start < end ? `${start}|${end}` : `${end}|${start}`;
  return `${segment?.physicalOwner ?? segment?.netGroupKey ?? segment?.net ?? ""}\u0000${geometry}`;
}

function queryAxisBuckets(buckets, minimum, maximum, box, found) {
  visitAxisBuckets(buckets, minimum, maximum, (records) => {
    collectIntersectingRecords(records, box, found);
    return false;
  }, true);
}

function someAxisBuckets(buckets, minimum, maximum, box, predicate) {
  const visit = (records) => {
    for (const record of records || []) {
      // Keep this high-frequency count loop specialized to segment records.
      // boxesIntersect also sees tree and group bounds. Preserve its inclusive
      // tests and read the current query after every caller-owned predicate.
      const bounds = record.box;
      if (bounds.right >= Math.min(box.left, box.right) &&
          bounds.left <= Math.max(box.left, box.right) &&
          bounds.bottom >= Math.min(box.top, box.bottom) &&
          bounds.top <= Math.max(box.top, box.bottom) &&
          predicate(record.segment)) return true;
    }
    return false;
  };
  return visitAxisBuckets(buckets, minimum, maximum, visit);
}

function visitAxisBuckets(buckets, minimum, maximum, visit, includeIndeterminate = false) {
  const span = requireIndexRange(minimum, maximum);
  if (span <= buckets.size * 2) {
    for (let key = minimum; key <= maximum; key += 1) {
      if (visit(buckets.get(key))) return true;
    }
    return false;
  }
  for (const [key, records] of buckets) {
    if ((includeIndeterminate ? !(key < minimum || key > maximum) : key >= minimum && key <= maximum)
      && visit(records)) return true;
  }
  return false;
}

function foreignGroups(index, records) {
  let cache = foreignBucketCaches.get(index);
  if (!cache) { cache = new WeakMap(); foreignBucketCaches.set(index, cache); }
  let entry = cache.get(records);
  if (!entry || entry.length > records.length) {
    entry = { length: 0, rows: [], owners: new Map(), orderByRecord: null };
    cache.set(records, entry);
  }
  for (; entry.length < records.length; entry.length++) {
    const record = records[entry.length];
    if (entry.orderByRecord) entry.orderByRecord.set(record, entry.length);
    const descriptor = Object.getOwnPropertyDescriptor(record.segment, "netGroupKey");
    const immutable = Object.isFrozen(record.segment) && descriptor && Object.hasOwn(descriptor, "value")
      && !Number.isNaN(record.box.left) && !Number.isNaN(record.box.right)
      && !Number.isNaN(record.box.top) && !Number.isNaN(record.box.bottom);
    const owner = immutable ? descriptor.value : undefined;
    let holder = immutable ? entry.owners.get(owner) : undefined;
    if (!holder) {
      if (immutable) entry.owners.set(owner, { row: record, position: entry.rows.length });
      entry.rows.push(record);
    } else {
      if (holder.row.segment) {
        holder.row = { owner, box: { ...holder.row.box }, members: [holder.row] };
        entry.rows[holder.position] = holder.row;
        if (!entry.orderByRecord) entry.orderByRecord = new Map(records.map((item, order) => [item, order]));
      }
      const row = holder.row;
      row.members.push(record);
      row.box.left = Math.min(row.box.left, record.box.left);
      row.box.right = Math.max(row.box.right, record.box.right);
      row.box.top = Math.min(row.box.top, record.box.top);
      row.box.bottom = Math.max(row.box.bottom, record.box.bottom);
    }
  }
  return entry;
}

function visitForeignRecords(index, records, box, netGroupKey, visit) {
  if (!records?.length) return false;
  for (const row of foreignGroups(index, records).rows) {
    if (row.segment) {
      if (boxesIntersect(row.box, box) && visit(row)) return true;
      continue;
    }
    if (row.owner === netGroupKey || !boxesIntersect(row.box, box)) continue;
    for (const record of row.members) {
      if (boxesIntersect(record.box, box) && visit(record)) return true;
    }
  }
  return false;
}

function queryForeignAxis(index, buckets, box, axis, netGroupKey) {
  const range = getCellRange(box, index.cellSize, false);
  const minimum = axis === "x" ? range.minColumn : range.minRow;
  const maximum = axis === "x" ? range.maxColumn : range.maxRow;
  const found = new Set();
  visitAxisBuckets(buckets, minimum, maximum, (records) => {
    if (!records?.length) return false;
    const entry = foreignGroups(index, records);
    if (!entry.orderByRecord) {
      for (const record of entry.rows) if (boxesIntersect(record.box, box)
        && !index.inactiveSegments.has(record.segment) && record.segment.netGroupKey !== netGroupKey) found.add(record);
      return false;
    }
    const accepted = [];
    visitForeignRecords(index, records, box, netGroupKey, (record) => {
      if (!index.inactiveSegments.has(record.segment) && record.segment.netGroupKey !== netGroupKey)
        accepted.push(record);
      return false;
    });
    accepted.sort((a, b) => entry.orderByRecord.get(a) - entry.orderByRecord.get(b));
    for (const record of accepted) found.add(record);
    return false;
  }, true);
  return [...found].map((record) => record.segment);
}

function collectIntersectingRecords(records, box, found) {
  for (const record of records || []) {
    if (boxesIntersect(record.box, box)) found.add(record);
  }
}

export function createNodeSpatialIndex(nodes, cellSize = 128) {
  return new NodeSpatialIndex(nodes, cellSize);
}

function insertRecordRange(buckets, minimum, maximum, record) {
  requireIndexRange(minimum, maximum);
  for (let key = minimum; key <= maximum; key += 1) {
    insertAxisBucket(buckets, key, record);
  }
}

function queryNodeAxis(buckets, box, axis, cellSize) {
  const range = getCellRange(box, cellSize, false);
  const minimum = axis === "x" ? range.minColumn : range.minRow;
  const maximum = axis === "x" ? range.maxColumn : range.maxRow;
  const found = new Set();
  queryAxisBuckets(buckets, minimum, maximum, box, found);
  return [...found].map((record) => record.segment);
}

export function computeNodeCollectionBox(nodes, padding = 0) {
  if (!nodes || nodes.length === 0) {
    return { left: 0, right: 0, top: 0, bottom: 0 };
  }
  let left = Infinity;
  let right = -Infinity;
  let top = Infinity;
  let bottom = -Infinity;
  for (const node of nodes) {
    left = Math.min(left, node.x);
    right = Math.max(right, node.x + node.width);
    top = Math.min(top, node.y);
    bottom = Math.max(bottom, node.y + node.height);
  }
  return { left: left - padding, right: right + padding, top: top - padding, bottom: bottom + padding };
}

export function segmentBox(segment, padding = 0) {
  const start = segment?.start, end = segment?.end;
  if (!Number.isFinite(start?.x) || !Number.isFinite(start?.y) || !Number.isFinite(end?.x) || !Number.isFinite(end?.y) ||
      !Number.isFinite(padding)) throw invalidIndexRange("invalid-index-box-or-cell-size");
  return {
    left: Math.min(start.x, end.x) - padding,
    right: Math.max(start.x, end.x) + padding,
    top: Math.min(start.y, end.y) - padding,
    bottom: Math.max(start.y, end.y) + padding
  };
}

function getCellRange(box, cellSize, normalize = true) {
  if (!box || !Number.isFinite(cellSize) || cellSize <= 0) throw invalidIndexRange("invalid-index-box-or-cell-size");
  const { left: firstX, right: lastX, top: firstY, bottom: lastY } = box;
  if (!Number.isFinite(firstX) || !Number.isFinite(lastX) || !Number.isFinite(firstY) || !Number.isFinite(lastY)) {
    throw invalidIndexRange("invalid-index-box-or-cell-size");
  }
  // Directional queries preserve endpoint order: negative padding may invert
  // their bucket range, whose empty enumeration is part of the existing API.
  // Generic box queries and bounded counts explicitly normalize their bounds.
  const left = normalize ? Math.min(firstX, lastX) : firstX;
  const right = normalize ? Math.max(firstX, lastX) : lastX;
  const top = normalize ? Math.min(firstY, lastY) : firstY;
  const bottom = normalize ? Math.max(firstY, lastY) : lastY;
  const range = {
    minColumn: Math.floor(left / cellSize),
    maxColumn: Math.floor(right / cellSize),
    minRow: Math.floor(top / cellSize),
    maxRow: Math.floor(bottom / cellSize)
  };
  requireIndexRange(range.minColumn, range.maxColumn);
  requireIndexRange(range.minRow, range.maxRow);
  return range;
}

function requireIndexRange(minimum, maximum) {
  if (!Number.isSafeInteger(minimum) || !Number.isSafeInteger(maximum)) throw invalidIndexRange("unsafe-bucket-coordinate");
  const span = maximum - minimum + 1;
  if (!Number.isFinite(span)) throw invalidIndexRange("bucket-span-overflow");
  // Large finite spans deliberately keep the occupied-bucket query fallback.
  // Requiring the span itself to be a safe integer would reject that path.
  return span;
}

function invalidIndexRange(reason) {
  const error = new RangeError("Spatial index requires safely representable finite bucket coordinates");
  error.code = "geometry.spatial-index-invalid";
  error.diagnostic = { field: "bucket-range", reason };
  return error;
}
