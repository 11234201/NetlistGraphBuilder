// Independent measured-shape predicates shared by research visibility and
// conservative Bezier hull certification. No quality-evaluator dependency.
export const EPSILON = 1e-10;
export const cross = (a, b) => a.x * b.y - a.y * b.x;
export const subtract = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
export const along = (a, direction, distance) => ({ x: a.x + direction.x * distance, y: a.y + direction.y * distance });

export function bounds(points) {
  return { x0: Math.min(...points.map(point => point.x)), x1: Math.max(...points.map(point => point.x)),
    y0: Math.min(...points.map(point => point.y)), y1: Math.max(...points.map(point => point.y)) };
}

export function rayBoundary(origin, direction, shape, tick) {
  if (!pointInsideShape(origin, shape, tick)) return null;
  if (shape.type === "ellipse") {
    const x = (origin.x - shape.cx) / shape.rx, y = (origin.y - shape.cy) / shape.ry;
    const dx = direction.x / shape.rx, dy = direction.y / shape.ry;
    const a = dx * dx + dy * dy, b = x * dx + y * dy, c = x * x + y * y - 1;
    const discriminant = b * b - a * c;
    return discriminant >= 0 ? (-b + Math.sqrt(discriminant)) / a : null;
  }
  let exit = Infinity;
  for (let i = 0; i < shape.points.length; i++) {
    tick();
    const first = shape.points[i], side = subtract(shape.points[(i + 1) % shape.points.length], first);
    const denominator = cross(direction, side);
    if (Math.abs(denominator) <= EPSILON) continue;
    const relative = subtract(first, origin);
    const distance = cross(relative, side) / denominator, fraction = cross(relative, direction) / denominator;
    if (distance > EPSILON && fraction >= -EPSILON && fraction <= 1 + EPSILON) exit = Math.min(exit, distance);
  }
  return Number.isFinite(exit) ? exit : null;
}

export function pointInsideShape(point, shape, tick, epsilon = EPSILON) {
  if (shape.type === "ellipse") return ((point.x - shape.cx) / shape.rx) ** 2 + ((point.y - shape.cy) / shape.ry) ** 2 < 1 - epsilon;
  return pointInsidePolygon(point, shape.points, tick, epsilon);
}

function pointInsidePolygon(point, polygon, tick, epsilon = EPSILON) {
  let inside = false;
  for (let i = 0; i < polygon.length; i++) {
    tick();
    const a = polygon[i], b = polygon[(i + 1) % polygon.length], side = subtract(b, a), relative = subtract(point, a);
    const length = Math.hypot(side.x, side.y);
    if (Math.abs(cross(side, relative)) <= epsilon * Math.max(1, length) &&
      point.x >= Math.min(a.x, b.x) - epsilon && point.x <= Math.max(a.x, b.x) + epsilon &&
      point.y >= Math.min(a.y, b.y) - epsilon && point.y <= Math.max(a.y, b.y) + epsilon) return false;
    if ((a.y > point.y) !== (b.y > point.y) && point.x < a.x + (point.y - a.y) * side.x / side.y) inside = !inside;
  }
  return inside;
}

export function segmentInsideShape(start, end, shape, tick) {
  if (shape.type === "ellipse") {
    const x = (start.x - shape.cx) / shape.rx, y = (start.y - shape.cy) / shape.ry;
    const dx = (end.x - start.x) / shape.rx, dy = (end.y - start.y) / shape.ry;
    const denominator = dx * dx + dy * dy;
    const t = denominator ? Math.max(0, Math.min(1, -(x * dx + y * dy) / denominator)) : 0;
    return (x + t * dx) ** 2 + (y + t * dy) ** 2 < 1 - EPSILON;
  }
  return segmentInsidePolygon(start, end, shape.points, tick);
}

function segmentInsidePolygon(start, end, polygon, tick) {
  if (pointInsidePolygon(start, polygon, tick) || pointInsidePolygon(end, polygon, tick)) return true;
  const direction = subtract(end, start), cuts = [0, 1];
  for (let i = 0; i < polygon.length; i++) {
    tick();
    const first = polygon[i], side = subtract(polygon[(i + 1) % polygon.length], first);
    const denominator = cross(direction, side);
    if (Math.abs(denominator) <= EPSILON) continue;
    const relative = subtract(first, start), t = cross(relative, side) / denominator, u = cross(relative, direction) / denominator;
    if (t > 0 && t < 1 && u >= -EPSILON && u <= 1 + EPSILON) cuts.push(t);
  }
  cuts.sort((a, b) => { tick(); return a - b; });
  for (let i = 1; i < cuts.length; i++) {
    tick();
    if (cuts[i] - cuts[i - 1] > EPSILON && pointInsidePolygon(along(start, direction, (cuts[i] + cuts[i - 1]) / 2), polygon, tick)) return true;
  }
  return false;
}

export function triangleInsideShape(triangle, shape, tick) {
  for (let i = 0; i < 3; i++) {
    tick();
    if (segmentInsideShape(triangle[i], triangle[(i + 1) % 3], shape, tick)) return true;
  }
  if (shape.type === "ellipse") return pointInsidePolygon({ x: shape.cx, y: shape.cy }, triangle, tick);
  // Covers containment in either direction and overlapping coincident edges.
  const center = { x: (triangle[0].x + triangle[1].x + triangle[2].x) / 3, y: (triangle[0].y + triangle[1].y + triangle[2].y) / 3 };
  if (pointInsidePolygon(center, shape.points, tick)) return true;
  for (let i = 0; i < shape.points.length; i++) {
    tick();
    if (segmentInsidePolygon(shape.points[i], shape.points[(i + 1) % shape.points.length], triangle, tick)) return true;
  }
  return false;
}
