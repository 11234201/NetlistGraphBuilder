const DEFAULT_WIRE_STROKE_WIDTH = 1.6;

// Physical routes are painted as separate SVG paths so each segment keeps
// its own logical hit membership. Overlap the two strokes at real elbows
// by extending one visible path over its perpendicular same-route neighbor.
export function getWireElbowExtensions(segments, strokeWidth) {
  if (!Number.isFinite(strokeWidth) || strokeWidth <= DEFAULT_WIRE_STROKE_WIDTH || segments.length < 2) return null;
  const vertices = new Map(), elbows = new Map();
  for (const segment of segments) {
    const { start, end } = segment;
    const horizontal = start.y === end.y && start.x !== end.x;
    const vertical = start.x === end.x && start.y !== end.y;
    if (!horizontal && !vertical) continue;
    add(start, end, "before");
    add(end, start, "after");

    function add(point, other, endKey) {
      const key = `${point.x}:${point.y}`;
      const entry = vertices.get(key);
      if (!entry) {
        vertices.set(key, [{ segment, point, other, horizontal, endKey }]);
      } else if (entry.length < 3) {
        entry.push({ segment, point, other, horizontal, endKey });
      }
    }
  }
  for (const ends of vertices.values()) {
    if (ends.length !== 2 || ends[0].horizontal === ends[1].horizontal) continue;
    const [horizontal, vertical] = ends[0].horizontal ? ends : [ends[1], ends[0]];
    const { point, other } = vertical;
    const delta = other.y - point.y;
    let extension = elbows.get(horizontal.segment);
    if (!extension) {
      extension = {};
      elbows.set(horizontal.segment, extension);
    }
    extension[horizontal.endKey] = {
      x: point.x, y: point.y + Math.sign(delta) * Math.min(Math.abs(delta), strokeWidth)
    };
  }
  return elbows.size ? elbows : null;
}
