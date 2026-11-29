import { JunctionPointIndex } from "./junction_point_index.js";

export const WIRE_JUNCTION_RADIUS = 2.8;
// Leave room around the dot even for a highlighted foreign wire (3.2px).
const FOREIGN_JUNCTION_CLEARANCE = 6;
const DISPLAY_SCALE = 10;

/**
 * A display-only gap keeps a foreign wire from appearing connected to a dot.
 * The original continuous path remains the hit area. Routes and membership
 * are never changed. Index only dots and produce paths lazily with the scene.
 * Overlapping dots from different physical routes cannot be disambiguated
 * this way; those unsupported geometries retain the legacy presentation.
 */
export function createJunctionPathReader(wires) {
  const points = [], seen = new Map();
  for (const wire of wires) {
    for (const point of wire.junctions || []) {
      // Test the coordinates actually painted by SVG, including its 0.1px
      // quantization. Touching dots are as ambiguous as overlapping dots.
      const rendered = {x:round(point.x), y:round(point.y), owner:wire.physicalOwner};
      const key = `${rendered.x}:${rendered.y}`;
      if (!seen.has(rendered.owner)) seen.set(rendered.owner, new Set());
      if (seen.get(rendered.owner).has(key)) continue;
      seen.get(rendered.owner).add(key);
      points.push(rendered);
    }
  }
  if (points.length === 0) return () => null;
  const index = new JunctionPointIndex(points);
  for (const point of points) {
    const separate = index.visit(pointBox(point, WIRE_JUNCTION_RADIUS * 2), point.owner, (other) =>
      !junctionsTouch(point, other));
    if (!separate) return null;
  }
  return (wire) => {
    const gapsBySegment = new Map();
    for (let i = 1; i < wire.points.length; i += 1) {
      const start = wire.points[i - 1], end = wire.points[i];
      const horizontal = start.y === end.y;
      const origin = horizontal ? start.x : start.y;
      const finish = horizontal ? end.x : end.y;
      const low = Math.min(origin, finish), high = Math.max(origin, finish);
      const gaps = [];
      const box = { left: Math.min(start.x, end.x) - FOREIGN_JUNCTION_CLEARANCE,
        right: Math.max(start.x, end.x) + FOREIGN_JUNCTION_CLEARANCE,
        top: Math.min(start.y, end.y) - FOREIGN_JUNCTION_CLEARANCE,
        bottom: Math.max(start.y, end.y) + FOREIGN_JUNCTION_CLEARANCE };
      index.visit(box, wire.physicalOwner, (point) => {
        const offset = Math.abs(horizontal ? point.y - start.y : point.x - start.x);
        if (offset >= FOREIGN_JUNCTION_CLEARANCE) return;
        const extent = Math.sqrt(FOREIGN_JUNCTION_CLEARANCE ** 2 - offset ** 2);
        const center = horizontal ? point.x : point.y;
        const from = Math.max(low, center - extent), to = Math.min(high, center + extent);
        if (from < to) gaps.push([from, to]);
      });
      if (gaps.length > 0) gapsBySegment.set(i, gaps.sort((a, b) => a[0] - b[0] || a[1] - b[1]));
    }
    if (gapsBySegment.size === 0) return null;
    const parts = [];
    for (let i = 1; i < wire.points.length; i += 1) {
      const start = wire.points[i - 1], end = wire.points[i], horizontal = start.y === end.y;
      const origin = horizontal ? start.x : start.y, finish = horizontal ? end.x : end.y;
      const low = Math.min(origin, finish), high = Math.max(origin, finish);
      let cursor = low;
      const emit = (from, to) => {
        if (from >= to) return;
        const point = (value) => horizontal ? `${round(value)} ${round(start.y)}` : `${round(start.x)} ${round(value)}`;
        parts.push(`M ${point(from)} L ${point(to)}`);
      };
      for (const [from, to] of gapsBySegment.get(i) || []) {
        emit(cursor, from);
        cursor = Math.max(cursor, to);
      }
      emit(cursor, high);
    }
    return parts.join(" ");
  };
}

function pointBox(point, padding) {
  const x = Math.round(point.x * DISPLAY_SCALE), y = Math.round(point.y * DISPLAY_SCALE);
  const radius = Math.round(padding * DISPLAY_SCALE);
  return {left:(x - radius) / DISPLAY_SCALE, right:(x + radius) / DISPLAY_SCALE,
    top:(y - radius) / DISPLAY_SCALE, bottom:(y + radius) / DISPLAY_SCALE};
}

function junctionsTouch(a, b) {
  // Integer display units also keep shifted tangent pairs (e.g. 2.8/8.4)
  // from escaping the test through floating-point subtraction or box edges.
  const dx = Math.round(a.x * DISPLAY_SCALE) - Math.round(b.x * DISPLAY_SCALE);
  const dy = Math.round(a.y * DISPLAY_SCALE) - Math.round(b.y * DISPLAY_SCALE);
  return dx * dx + dy * dy <= (WIRE_JUNCTION_RADIUS * 2 * DISPLAY_SCALE) ** 2;
}

function round(value) {
  return Math.round(value * DISPLAY_SCALE) / DISPLAY_SCALE;
}
