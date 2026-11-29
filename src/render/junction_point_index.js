// Static range index for display-only junction queries. X ranges decompose into
// balanced subtrees; each subtree has a Y-sorted view. Long thin empty queries
// therefore do not scan every occupied column, or every point in a shared row.
const MIXED_OWNER = Symbol("mixed junction owners");
const LEAF_SIZE = 16;

export class JunctionPointIndex {
  constructor(points) {
    const ordered = points.toSorted(compareX);
    this.root_ = ordered.length ? build(ordered, 0, ordered.length) : null;
    this.queries_ = 0;
    this.visitedNodes_ = 0;
    this.examinedPoints_ = 0;
  }

  visit(box, excludedOwner, visitor) {
    this.queries_++;
    const visit = (node) => {
      if (!node) return true;
      this.visitedNodes_++;
      if (node.owner === excludedOwner || node.maxX < box.left || node.minX > box.right ||
          node.maxY < box.top || node.minY > box.bottom) return true;
      if (node.left && (node.minX < box.left || node.maxX > box.right)) {
        return visit(node.left) && visit(node.right);
      }
      const first = lowerY(node.points, box.top), end = upperY(node.points, box.bottom);
      for (let index = first; index < end;) {
        const point = node.points[index];
        this.examinedPoints_++;
        if (point.owner === excludedOwner) {
          index = node.ownerRunEnds[index];
          continue;
        }
        index++;
        if (point.x >= box.left && point.x <= box.right && visitor(point) === false) return false;
      }
      return true;
    };
    return visit(this.root_);
  }

  get metrics() {
    return {queries:this.queries_, visitedNodes:this.visitedNodes_, examinedPoints:this.examinedPoints_};
  }
}

function build(ordered, first, end) {
  const middle = first + Math.floor((end - first) / 2);
  const left = end - first > LEAF_SIZE ? build(ordered, first, middle) : null;
  const right = left ? build(ordered, middle, end) : null;
  const points = left ? merge(left.points, right.points) : ordered.slice(first, end).sort(compareY);
  const ownerRunEnds = new Uint32Array(points.length);
  for (let index = points.length - 1; index >= 0; index--) {
    ownerRunEnds[index] = index + 1 < points.length && points[index].owner === points[index + 1].owner
      ? ownerRunEnds[index + 1] : index + 1;
  }
  return {left, right, points, ownerRunEnds, owner:ownerRunEnds[0] === points.length ? points[0].owner : MIXED_OWNER,
    minX:ordered[first].x, maxX:ordered[end - 1].x, minY:points[0].y, maxY:points.at(-1).y};
}

function merge(left, right) {
  const merged = [];
  let a = 0, b = 0;
  while (a < left.length && b < right.length) {
    if (compareY(left[a], right[b]) <= 0) merged.push(left[a++]);
    else merged.push(right[b++]);
  }
  while (a < left.length) merged.push(left[a++]);
  while (b < right.length) merged.push(right[b++]);
  return merged;
}

function lowerY(points, value) {
  let low = 0, high = points.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (points[middle].y < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

function upperY(points, value) {
  let low = 0, high = points.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (points[middle].y <= value) low = middle + 1;
    else high = middle;
  }
  return low;
}

function compareX(a, b) {
  return a.x - b.x || compareY(a, b);
}

function compareY(a, b) {
  return a.y - b.y || a.x - b.x || String(a.owner).localeCompare(String(b.owner));
}
