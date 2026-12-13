// Axis buckets are already local in one dimension. Sort on the other axis
// and keep a bounding box per subtree, with one copy of each record even
// for segments spanning millions of cells. Only private, static buckets
// may be reordered. Small buckets are already a single leaf.
const LEAF_SIZE = 16;

export function indexAxisBuckets(buckets, coordinate, metrics) {
  for (const [key, records] of buckets) {
    if (metrics) metrics.indexedRecords += records.length;
    if (records.length <= LEAF_SIZE) continue;
    records.sort((a, b) => {
      if (metrics) metrics.buildComparisons++;
      return a.box[coordinate] - b.box[coordinate];
    });
    buckets.set(key, { records, root: build(records, 0, records.length, metrics) });
  }
}

function build(records, first, end, metrics) {
  if (metrics) metrics.builtNodes++;
  if (end - first <= LEAF_SIZE) {
    const box = { ...records[first].box };
    for (let i = first + 1; i < end; i++) extend(box, records[i].box);
    return { box, first, end };
  }
  const middle = first + Math.floor((end - first) / 2);
  const left = build(records, first, middle, metrics);
  const right = build(records, middle, end, metrics);
  return { box: extend({ ...left.box }, right.box), left, right };
}

function extend(box, other) {
  box.left = Math.min(box.left, other.left);
  box.right = Math.max(box.right, other.right);
  box.top = Math.min(box.top, other.top);
  box.bottom = Math.max(box.bottom, other.bottom);
  return box;
}

export function collectAxisSegments(bucket, box, result, metrics) {
  if (!bucket) return;
  if (Array.isArray(bucket)) {
    if (metrics) metrics.examinedRecords += bucket.length;
    for (const record of bucket) if (boxesIntersect(record.box, box)) result.push(record.segment);
    return;
  }
  const hits = [];
  function visit(node) {
    if (metrics) metrics.visitedNodes++;
    if (!boxesIntersect(node.box, box)) return;
    if (node.left) {
      visit(node.left);
      visit(node.right);
      return;
    }
    if (metrics) metrics.examinedRecords += node.end - node.first;
    for (let i = node.first; i < node.end; i++) {
      const record = bucket.records[i];
      if (boxesIntersect(record.box, box)) hits.push(record);
    }
  }
  visit(bucket.root);
  // Restore insertion order within this bucket, retaining duplicate items.
  if (hits.length > 1) hits.sort((a, b) => a.ordinal - b.ordinal);
  for (const record of hits) result.push(record.segment);
}

export function boxesIntersect(left, right) {
  return left.right >= Math.min(right.left, right.right) &&
    left.left <= Math.max(right.left, right.right) &&
    left.bottom >= Math.min(right.top, right.bottom) &&
    left.top <= Math.max(right.top, right.bottom);
}
