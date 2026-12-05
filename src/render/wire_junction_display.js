import { JunctionPointIndex } from "./junction_point_index.js";

export const WIRE_JUNCTION_RADIUS = 2.8;
const JUNCTION_RADIUS_PER_STROKE = 4 / 3;
// Visible gap plus half of the 3.2px highlighted wire stroke.
const FOREIGN_STROKE_MARGIN = 3.2;
const DISPLAY_SCALE = 10;

export function getWireJunctionRadius(wire) {
  const width = wire.appearance?.strokeWidth;
  return Number.isFinite(width)
    ? Math.max(WIRE_JUNCTION_RADIUS, round(width * JUNCTION_RADIUS_PER_STROKE)) : WIRE_JUNCTION_RADIUS;
}

/**
 * A display-only gap keeps a foreign wire from appearing connected to a dot.
 * The original continuous path remains the hit area. Routes and membership
 * are never changed. Index only dots and produce paths lazily with the scene.
 * Reduce enlarged dots where the default size still separates them.
 * Dots that touch at the default size retain the legacy presentation.
 */
export function createJunctionPathReader(wires) {
  const points = [], byOwner = new Map();
  let maximumRadius = WIRE_JUNCTION_RADIUS;
  for (const wire of wires) {
    for (const point of wire.junctions || []) {
      // Test the coordinates actually painted by SVG, including its 0.1px
      // quantization. Touching dots are as ambiguous as overlapping dots.
      const radius = getWireJunctionRadius(wire);
      const rendered = {x:round(point.x), y:round(point.y), owner:wire.physicalOwner, radius};
      const key = pointKey(rendered);
      if (!byOwner.has(rendered.owner)) byOwner.set(rendered.owner, new Map());
      const pointByPosition = byOwner.get(rendered.owner);
      if (pointByPosition.has(key)) continue;
      pointByPosition.set(key, rendered);
      points.push(rendered);
      maximumRadius = Math.max(maximumRadius, radius);
    }
  }
  if (points.length === 0) return () => null;
  const index = new JunctionPointIndex(points);
  const reduced = new Set();
  for (const point of points) {
    const separate = index.visit(pointBox(point, point.radius + maximumRadius), point.owner, (other) => {
      if (junctionsTouch(point, other, WIRE_JUNCTION_RADIUS * 2)) return false;
      if (junctionsTouch(point, other, point.radius + other.radius)) {
        if (point.radius > WIRE_JUNCTION_RADIUS) reduced.add(point);
        if (other.radius > WIRE_JUNCTION_RADIUS) reduced.add(other);
      }
    });
    if (!separate) return null;
  }
  // Evaluate every pair against the same nominal sizes before adjusting paint.
  // The range index holds these records by coordinate and owner, which stay fixed.
  for (const point of reduced) point.radius = WIRE_JUNCTION_RADIUS;
  const readPath = (wire) => {
    const paintPoints = wire.paintPoints || wire.points;
    const width = wire.appearance?.strokeWidth;
    const margin = Number.isFinite(width) ? Math.max(FOREIGN_STROKE_MARGIN, width / 2 + FOREIGN_STROKE_MARGIN / 2)
      : FOREIGN_STROKE_MARGIN;
    const maximumClearance = maximumRadius + margin;
    const gapsBySegment = new Map();
    for (let i = 1; i < paintPoints.length; i += 1) {
      const start = paintPoints[i - 1], end = paintPoints[i];
      const horizontal = start.y === end.y;
      const origin = horizontal ? start.x : start.y;
      const finish = horizontal ? end.x : end.y;
      const low = Math.min(origin, finish), high = Math.max(origin, finish);
      const gaps = [];
      const box = { left: Math.min(start.x, end.x) - maximumClearance,
        right: Math.max(start.x, end.x) + maximumClearance,
        top: Math.min(start.y, end.y) - maximumClearance,
        bottom: Math.max(start.y, end.y) + maximumClearance };
      index.visit(box, wire.physicalOwner, (point) => {
        const clearance = point.radius + margin;
        const offset = Math.abs(horizontal ? point.y - start.y : point.x - start.x);
        if (offset >= clearance) return;
        const extent = Math.sqrt(clearance ** 2 - offset ** 2);
        const center = horizontal ? point.x : point.y;
        const from = Math.max(low, center - extent), to = Math.min(high, center + extent);
        if (from < to) gaps.push([from, to]);
      });
      if (gaps.length > 0) gapsBySegment.set(i, gaps.sort((a, b) => a[0] - b[0] || a[1] - b[1]));
    }
    if (gapsBySegment.size === 0) return null;
    const parts = [];
    let previousEnd = null;
    for (let i = 1; i < paintPoints.length; i += 1) {
      const start = paintPoints[i - 1], end = paintPoints[i], horizontal = start.y === end.y;
      const origin = horizontal ? start.x : start.y, finish = horizontal ? end.x : end.y;
      const low = Math.min(origin, finish), high = Math.max(origin, finish);
      let cursor = low;
      const sections = [];
      const emit = (from, to) => {
        if (from >= to) return;
        sections.push([from, to]);
      };
      for (const [from, to] of gapsBySegment.get(i) || []) {
        emit(cursor, from);
        cursor = Math.max(cursor, to);
      }
      emit(cursor, high);
      const point = (value) => horizontal ? `${round(value)} ${round(start.y)}` : `${round(start.x)} ${round(value)}`;
      if (!wire.paintPoints) {
        for (const [from, to] of sections) parts.push(`M ${point(from)} L ${point(to)}`);
        continue;
      }
      // Retain a same-route elbow in the visible path unless the gap actually
      // cuts its endpoint. The original points remain the continuous hit area.
      const reversed = finish < origin;
      if (reversed) sections.reverse();
      for (const section of sections) {
        const from = point(section[reversed ? 1 : 0]), to = point(section[reversed ? 0 : 1]);
        parts.push(previousEnd === from ? `L ${to}` : `M ${from} L ${to}`);
        previousEnd = to;
      }
    }
    return parts.join(" ");
  };
  readPath.radiusFor = (wire, point) => byOwner.get(wire.physicalOwner)?.get(pointKey(point))?.radius
    ?? getWireJunctionRadius(wire);
  return readPath;
}

function pointKey(point) {
  return `${round(point.x)}:${round(point.y)}`;
}

function pointBox(point, padding) {
  const x = Math.round(point.x * DISPLAY_SCALE), y = Math.round(point.y * DISPLAY_SCALE);
  const radius = Math.round(padding * DISPLAY_SCALE);
  return {left:(x - radius) / DISPLAY_SCALE, right:(x + radius) / DISPLAY_SCALE,
    top:(y - radius) / DISPLAY_SCALE, bottom:(y + radius) / DISPLAY_SCALE};
}

function junctionsTouch(a, b, sumOfRadii) {
  // Integer display units also keep shifted tangent pairs (e.g. 2.8/8.4)
  // from escaping the test through floating-point subtraction or box edges.
  const dx = Math.round(a.x * DISPLAY_SCALE) - Math.round(b.x * DISPLAY_SCALE);
  const dy = Math.round(a.y * DISPLAY_SCALE) - Math.round(b.y * DISPLAY_SCALE);
  const sum = Math.round(sumOfRadii * DISPLAY_SCALE);
  return dx * dx + dy * dy <= sum * sum;
}

function round(value) {
  return Math.round(value * DISPLAY_SCALE) / DISPLAY_SCALE;
}
