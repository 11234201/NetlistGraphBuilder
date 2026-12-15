// Sparse Fenwick tree of deviations from an estimated height. Unvisited rows
// cost nothing. Offsets and inverse lookups don't depend on distance scrolled.
export function rowHeights(count, estimate = 36) {
  const values = new Map(), sums = new Map();
  function measure(i, height) {
    if (i < 0 || i >= count || !Number.isFinite(height) || height <= 0) return false;
    const delta = height - (values.get(i) ?? estimate);
    if (!delta) return false;
    values.set(i, height);
    for (let j = i + 1; j <= count; j += j & -j) sums.set(j, (sums.get(j) || 0) + delta);
    return true;
  }
  function offset(end) {
    let result = estimate * end;
    for (let j = end; j > 0; j -= j & -j) result += sums.get(j) || 0;
    return result;
  }
  function index(y) {
    let lo = 0, hi = count;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (offset(mid + 1) <= y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  return { measure, offset, index };
}

// Leave room for siblings in a shared scrollport. Only unmounted space is
// scaled, never the active rows. Local scrolls retain one-to-one pixel motion.
const extentLimit = 8_000_000;
export function listWindow(heights, count, y, height, target, previous, buffer = 5) {
  const full = heights.offset(count);
  const extent = Math.min(full, extentLimit);
  const jump = !previous || Math.abs(previous.y - y) > Math.max(height, 1);
  const shift = jump ? Math.max(0, Math.min(1, y / Math.max(1, extent - height))) * (full - extent)
    : previous.shift;
  const top = target != null ? heights.offset(target) : y + shift;
  const start = heights.index(top);
  const end = top + height <= 0 ? 0 : Math.min(count, heights.index(top + height - 0.01) + 1);
  const outside = top >= full || top + height <= 0;
  const short = count <= 8;
  // Consume the existing buffer on small scrolls. A seek or a compressed
  // scroll range always recomputes both spacers around the requested row.
  const reuse = !outside && !jump && target == null && full <= extentLimit &&
    previous.first <= Math.max(0, start - 1) && previous.last >= Math.min(count, end + 1) &&
    previous.last <= count && previous.last - previous.first <= end - start + 2 * buffer + 1;
  const first = short ? 0 : outside ? start : reuse ? previous.first : Math.max(0, start - buffer);
  const last = short ? count : outside ? end : reuse ? previous.last : Math.min(count, end + buffer);
  const gap = Math.min(full - extent, Math.max(0, top * (full - extent) / Math.max(1, full - height)));
  const before = Math.max(0, heights.offset(first) - gap);
  const after = Math.max(0, extent - before - (heights.offset(last) - heights.offset(first)));
  return { first, last, start, end, before, after, shift: gap, y: top - gap };
}

export function listMatches(count, textAt, query) {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!textAt || !words.length) return null;
  const matches = [];
  for (let i = 0; i < count; i++) {
    const text = String(textAt(i)).toLowerCase();
    if (words.every(word => text.includes(word))) matches.push(i);
  }
  return matches;
}

export function matchedPosition(matches, index) {
  if (!matches) return index;
  let lo = 0, hi = matches.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (matches[mid] < index) lo = mid + 1;
    else hi = mid;
  }
  return matches[lo] === index ? lo : -1;
}

export function categoryRows(categories, category, count) {
  if (!category || !categories?.values.some(([key]) => key === category)) return null;
  const order = [];
  for (let i = 0; i < count; i++) if (categories.valueAt(i) === category) order.push(i);
  return order;
}
