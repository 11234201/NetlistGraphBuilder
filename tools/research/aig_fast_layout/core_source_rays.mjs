// Conservative common-source stem reservation. Original corridor stems remain
// reserved even if another edge is later replaced: acceptance cannot depend on
// edge processing order or on a rollback/retry cycle. Queries are logarithmic
// in fanout; interval prefixes retain two owners so an edge ignores itself.
const LINE_EPSILON = 1e-7, ANGLE_EPSILON = 1e-10;
const dot = (a, b) => a.x * b.x + a.y * b.y;
const difference = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
const cross = (a, b) => a.x * b.y - a.y * b.x;

export function createSourceRayIndex(geometry, tick) {
  const nodes = new Map(geometry.nodes.map(node => [node.id, node]));
  const sources = new Map();
  let entries = 0;
  for (const edge of geometry.edges) {
    tick();
    const path = edge.paths[0], firstC = path.indexOf("C"), secondC = path.indexOf("C", firstC + 1);
    if (firstC < 0) continue;
    const prefix = path.slice(0, secondC < 0 ? path.length : secondC);
    const values = prefix.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g)?.map(Number);
    if (!values || values.length !== 8) continue;
    const points = Array.from({ length: 4 }, (_, i) => ({ x: values[i * 2], y: values[i * 2 + 1] }));
    const delta = difference(points[3], points[0]), length = Math.hypot(delta.x, delta.y);
    if (length <= LINE_EPSILON) continue;
    const direction = { x: delta.x / length, y: delta.y / length };
    const center = nodes.get(edge.source).center;
    if (points.some(point => Math.abs(cross(difference(point, center), direction)) > LINE_EPSILON)) continue;
    const distances = points.map(point => dot(difference(point, center), direction));
    const low = Math.min(...distances), high = Math.max(...distances);
    if (low < 0 || high - low <= LINE_EPSILON) continue;
    if (!sources.has(edge.source)) sources.set(edge.source, []);
    sources.get(edge.source).push({ id: edge.id, angle: Math.atan2(direction.y, direction.x), low, high }); entries++;
  }
  for (const [source, rays] of sources) {
    rays.sort((a, b) => { tick(); return a.angle - b.angle || a.low - b.low || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0); });
    const groups = [];
    for (const ray of rays) {
      tick();
      let group = groups.at(-1);
      if (!group || ray.angle - group.minAngle > ANGLE_EPSILON) {
        group = { minAngle: ray.angle, maxAngle: ray.angle, rays: [], prefix: [] }; groups.push(group);
      }
      group.maxAngle = ray.angle; group.rays.push(ray);
    }
    for (const group of groups) {
      group.rays.sort((a, b) => { tick(); return a.low - b.low || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0); });
      let first = null, second = null;
      for (const ray of group.rays) {
        tick();
        if (!first || ray.high > first.high) { second = first; first = ray; }
        else if (!second || ray.high > second.high) second = ray;
        group.prefix.push([first, second]);
      }
    }
    sources.set(source, groups);
  }
  return { entries, blocks(sourceId, edgeId, start, end, charge = tick) {
    const groups = sources.get(sourceId);
    if (!groups) return false;
    const delta = difference(end, start), length = Math.hypot(delta.x, delta.y);
    if (length <= LINE_EPSILON) return false;
    const direction = { x: delta.x / length, y: delta.y / length }, center = nodes.get(sourceId).center;
    // Reserved stems lie on rays through the source center. A parallel,
    // offset attachment is a different supporting line, not an overlap.
    if (Math.abs(cross(difference(start, center), direction)) > LINE_EPSILON) return false;
    const angle = Math.atan2(direction.y, direction.x);
    const low = dot(difference(start, center), direction), high = dot(difference(end, center), direction);
    let lower = 0, upper = groups.length;
    while (lower < upper) { charge(); const middle = (lower + upper) >>> 1;
      if (groups[middle].minAngle < angle - ANGLE_EPSILON) lower = middle + 1; else upper = middle; }
    for (let i = Math.max(0, lower - 1); i < groups.length && groups[i].minAngle <= angle + ANGLE_EPSILON; i++) {
      charge();
      const group = groups[i];
      if (group.maxAngle < angle - ANGLE_EPSILON) continue;
      let left = 0, right = group.rays.length;
      while (left < right) { charge(); const middle = (left + right) >>> 1;
        if (group.rays[middle].low < high - LINE_EPSILON) left = middle + 1; else right = middle; }
      if (!left) continue;
      const [first, second] = group.prefix[left - 1], other = first.id === edgeId ? second : first;
      if (other && other.high > low + LINE_EPSILON) return true;
    }
    return false;
  } };
}
