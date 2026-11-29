// Offline, provider-neutral screening of curve-geometry.v1. Cubics are flattened
// within an explicit tolerance; segment/ellipse and segment/polygon predicates
// then use actual shape interiors. These approximate curve metrics are not a
// proof of exact cubic clearance. Exhausted budgets never masquerade as zero.
const DEFAULTS = Object.freeze({ tolerance: 0.2, epsilon: 1e-7, gridSize: 64,
  endpointClipMaxLength: 0.25, endpointClipMaxDepth: 0.1,
  maxFlattenDepth: 18, maxSegments: 250000, maxIndexCells: 2000000,
  maxCandidateChecks: 3000000, maxPathCharacters: 8000000, maxPolygonVertices: 128,
  maxShapesPerNode: 16, maxExamples: 12 });

class BudgetExceeded extends Error {}

export function evaluateCurveQuality(geometry, options = {}) {
  const policy = { ...DEFAULTS, ...options };
  for (const key of Object.keys(DEFAULTS)) {
    if (!Number.isFinite(policy[key]) || policy[key] <= 0 ||
      (!['tolerance', 'epsilon', 'gridSize', 'endpointClipMaxLength', 'endpointClipMaxDepth'].includes(key) && !Number.isSafeInteger(policy[key]))) {
      throw new TypeError(`Invalid curve quality option: ${key}`);
    }
  }
  if (policy.epsilon >= policy.tolerance) throw new TypeError('epsilon must be smaller than tolerance');
  const work = { segments: 0, cubicSplits: 0, indexCells: 0, candidateChecks: 0, pathCharacters: 0 };
  const reasons = [];
  const collisions = new Set(), arrowCollisions = new Set(), overlaps = new Set(), nodeOverlaps = new Set();
  const endpointClips = new Map();
  const crossings = new Set(), selfCrossings = new Set(), touches = new Set();
  const examples = { curveNodeCollisions: [], arrowNodeCollisions: [], crossings: [], overlaps: [], nodeBoundingBoxOverlaps: [] };
  let totalCurveLength = 0, curveLengthErrorUpperBound = 0, cubicCount = 0;
  const charge = (key, limit, amount = 1) => {
    work[key] += amount;
    if (work[key] > policy[limit]) throw new BudgetExceeded(limit);
  };
  const example = (kind, value) => { if (examples[kind].length < policy.maxExamples) examples[kind].push(value); };
  const recordPair = (set, kind, left, right) => {
    const key = JSON.stringify([left, right]);
    if (!set.has(key)) { set.add(key); example(kind, { edgeId: left, nodeId: right }); }
  };
  const candidate = () => charge('candidateChecks', 'maxCandidateChecks');
  const nodeGrid = new Map(), segmentGrid = new Map();
  function boxCells(box) {
    const cells = [];
    const x0 = Math.floor((box.x0 - policy.epsilon) / policy.gridSize), x1 = Math.floor((box.x1 + policy.epsilon) / policy.gridSize);
    const y0 = Math.floor((box.y0 - policy.epsilon) / policy.gridSize), y1 = Math.floor((box.y1 + policy.epsilon) / policy.gridSize);
    if (![x0, x1, y0, y1].every(Number.isSafeInteger)) throw new BudgetExceeded('coordinateIndexRange');
    const count = (x1 - x0 + 1) * (y1 - y0 + 1);
    if (!Number.isSafeInteger(count)) throw new BudgetExceeded('maxIndexCells');
    charge('indexCells', 'maxIndexCells', count);
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) cells.push(`${x}:${y}`);
    return cells;
  }
  function segmentCells(a, b) {
    // Index narrow pieces, not a diagonal's potentially enormous bounding box.
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y)) / policy.gridSize));
    if (!Number.isSafeInteger(steps) || steps > policy.maxIndexCells) throw new BudgetExceeded('maxIndexCells');
    const cells = new Set();
    for (let i = 0; i < steps; i++) {
      const p = interpolate(a, b, i / steps), q = interpolate(a, b, (i + 1) / steps);
      for (const key of boxCells(segmentBox(p, q))) cells.add(key);
    }
    return [...cells];
  }
  function nearby(grid, cells) {
    const found = new Set();
    for (const key of cells) for (const item of grid.get(key) || []) {
      candidate(); // Charge even duplicate bucket visits: adversarial grids stay bounded.
      found.add(item);
    }
    return found;
  }
  function insert(grid, cells, item) {
    for (const key of cells) {
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push(item);
    }
  }
  try {
    validateEnvelope(geometry);
    const nodes = new Map();
    for (const node of geometry.nodes) {
      if (typeof node.id !== 'string' || nodes.has(node.id)) invalid('Missing or duplicate node ID');
      if (![node.x, node.y, node.width, node.height].every(Number.isFinite) || node.width <= 0 || node.height <= 0) invalid(`Invalid node bounds: ${node.id}`);
      if (!Array.isArray(node.shapes) || !node.shapes.length) invalid(`Node has no shapes: ${node.id}`);
      if (node.shapes.length > policy.maxShapesPerNode) throw new BudgetExceeded('maxShapesPerNode');
      const shapes = node.shapes.map(shape => validateShape(shape, node.id, policy.maxPolygonVertices));
      const shapeBounds = shapes.map(shapeBox);
      const item = { id: node.id, shapes, box: unionBoxes([ { x0: node.x, y0: node.y, x1: node.x + node.width, y1: node.y + node.height }, ...shapeBounds ]) };
      const cells = boxCells(item.box);
      for (const other of nearby(nodeGrid, cells)) {
        candidate();
        if (boxesOverlap(item.box, other.box, policy.epsilon)) {
          const pair = [item.id, other.id].sort();
          const key = JSON.stringify(pair);
          if (!nodeOverlaps.has(key)) { nodeOverlaps.add(key); example('nodeBoundingBoxOverlaps', { nodeIds: pair }); }
        }
      }
      nodes.set(node.id, item);
      insert(nodeGrid, cells, item);
    }
    const edgeIds = new Set();
    const segments = [];
    for (const edge of geometry.edges) {
      if (typeof edge.id !== 'string' || edgeIds.has(edge.id)) invalid('Missing or duplicate edge ID');
      if (!nodes.has(edge.source) || !nodes.has(edge.target)) invalid(`Missing edge endpoint: ${edge.id}`);
      if (!Array.isArray(edge.paths) || !edge.paths.length) invalid(`Missing edge curve: ${edge.id}`);
      edgeIds.add(edge.id);
      for (let pathIndex = 0; pathIndex < edge.paths.length; pathIndex++) {
        const path = edge.paths[pathIndex];
        if (typeof path !== 'string') invalid(`Invalid path: ${edge.id}`);
        charge('pathCharacters', 'maxPathCharacters', path.length);
        const subpaths = parsePath(path);
        for (let subpathIndex = 0; subpathIndex < subpaths.length; subpathIndex++) {
          const points = [subpaths[subpathIndex].start];
          function append(point, lengthError = 0) {
            const previous = points.at(-1);
            if (distance(previous, point) <= policy.epsilon) return;
            charge('segments', 'maxSegments');
            totalCurveLength += distance(previous, point);
            curveLengthErrorUpperBound += lengthError;
            points.push(point);
          }
          for (const command of subpaths[subpathIndex].commands) {
            if (command.type === 'L') append(command.end);
            else {
              cubicCount++;
              const stack = [{ points: [points.at(-1), command.first, command.second, command.end], depth: 0 }];
              while (stack.length) {
                const current = stack.pop(), [a, b, c, d] = current.points;
                const excess = distance(a, b) + distance(b, c) + distance(c, d) - distance(a, d);
                if (Math.max(pointSegmentDistance(b, a, d), pointSegmentDistance(c, a, d)) <= policy.tolerance && excess <= policy.tolerance) {
                  append(d, Math.max(0, excess));
                } else {
                  if (current.depth >= policy.maxFlattenDepth) throw new BudgetExceeded('maxFlattenDepth');
                  work.cubicSplits++;
                  // The stack is bounded by depth, and accepted leaves by maxSegments.
                  const [left, right] = splitCubic(current.points);
                  stack.push({ points: right, depth: current.depth + 1 }, { points: left, depth: current.depth + 1 });
                }
              }
            }
          }
          if (points.length < 2) invalid(`Curve has no nonzero segment: ${edge.id}`);
          for (let i = 0; i + 1 < points.length; i++) segments.push({ edgeId: edge.id, source: edge.source, target: edge.target,
            sourceStart: pathIndex === 0 && subpathIndex === 0 && i === 0,
            targetEnd: pathIndex === edge.paths.length - 1 && subpathIndex === subpaths.length - 1 && i === points.length - 2,
            pathIndex, subpathIndex, points, index: i, a: points[i], b: points[i + 1] });
        }
      }
      if (!Array.isArray(edge.arrows)) invalid(`Missing arrow array: ${edge.id}`);
      for (const rawArrow of edge.arrows) {
        const arrow = validateShape(rawArrow, `arrow of ${edge.id}`, policy.maxPolygonVertices);
        if (arrow.type !== 'polygon') throw new BudgetExceeded('unsupportedArrowShape');
        const cells = boxCells(shapeBox(arrow));
        for (const node of nearby(nodeGrid, cells)) {
          candidate();
          if (node.shapes.some(shape => polygonIntersectsShape(arrow.points, shape, policy.epsilon))) recordPair(arrowCollisions, 'arrowNodeCollisions', edge.id, node.id);
        }
      }
    }
    for (const segment of segments) {
      const cells = segmentCells(segment.a, segment.b);
      for (const node of nearby(nodeGrid, cells)) {
        candidate();
        let hardCollision = false;
        const clips = [];
        for (const shape of node.shapes) {
          if (!segmentEntersShape(segment.a, segment.b, shape, policy.epsilon)) continue;
          const clip = classifyEndpointClip(segment, node.id, shape, policy);
          if (clip) clips.push(clip); else hardCollision = true;
        }
        const key = JSON.stringify([segment.edgeId, node.id]);
        if (hardCollision) {
          endpointClips.delete(key);
          recordPair(collisions, 'curveNodeCollisions', segment.edgeId, node.id);
        } else if (clips.length && !collisions.has(key)) {
          endpointClips.set(key, { edgeId: segment.edgeId, nodeId: node.id, endpoint: clips[0].endpoint,
            intrusionLength: Math.max(...clips.map(clip => clip.intrusionLength)),
            depthUpperBound: Math.max(...clips.map(clip => clip.depthUpperBound)) });
        }
      }
      for (const other of nearby(segmentGrid, cells)) {
        candidate();
        const hit = segmentIntersection(segment.a, segment.b, other.a, other.b, policy.epsilon);
        if (!hit) continue;
        const pair = [segment.edgeId, other.edgeId].sort();
        const pairKey = JSON.stringify(pair);
        if (hit.kind === 'overlap') {
          if (!overlaps.has(pairKey)) { overlaps.add(pairKey); example('overlaps', { edgeIds: pair }); }
          continue;
        }
        const adjacent = segment.points === other.points && Math.abs(segment.index - other.index) <= 1;
        if (adjacent) continue;
        const eventKey = JSON.stringify([pair, quantize(hit.point.x, policy.epsilon * 16), quantize(hit.point.y, policy.epsilon * 16)]);
        if (transverseAt(segment, other, hit.point, policy.epsilon)) {
          const collection = segment.edgeId === other.edgeId ? selfCrossings : crossings;
          if (!collection.has(eventKey)) { collection.add(eventKey); example('crossings', { edgeIds: pair, point: hit.point, self: segment.edgeId === other.edgeId }); }
        } else touches.add(eventKey);
      }
      insert(segmentGrid, cells, segment);
    }
  } catch (error) {
    if (!(error instanceof BudgetExceeded)) throw error;
    reasons.push(error.message);
  }
  examples.endpointClipIntrusions = [...endpointClips.values()].slice(0, policy.maxExamples);
  const observed = { curveNodeCollisionCount: collisions.size, rawCurveNodeCollisionCount: collisions.size + endpointClips.size,
    endpointClipIntrusionCount: endpointClips.size, arrowNodeCollisionCount: arrowCollisions.size,
    crossingCount: crossings.size, selfCrossingCount: selfCrossings.size,
    overlapAmbiguityCount: overlaps.size, nonCrossingTouchCount: touches.size,
    nodeBoundingBoxOverlapCount: nodeOverlaps.size, totalCurveLength, curveLengthErrorUpperBound };
  return { ...Object.fromEntries(Object.entries(observed).map(([key, value]) => [key, reasons.length ? null : value])),
    incomplete: reasons.length > 0, incompleteReasons: reasons, observed, examples, segments: work.segments, work,
    precision: { method: 'adaptive-cubic-flattening-and-shape-interior-predicates', tolerance: policy.tolerance,
      epsilon: policy.epsilon, approximateCurves: cubicCount > 0, cubicCount,
      countUnits: 'Unique edge-node pairs; unique transverse points per edge pair; unique overlapping edge pairs. Self-crossings are separate.',
      endpointClipRule: 'Only one short interior interval at the actual source start or target end; both length and conservative depth bound must satisfy the explicit policy. Any other segment entering the same node overrides the clip classification.',
      limitation: 'Counts refer to the tolerance-flattened curves, not a proof of exact cubic clearance. Endpoint-only touches are not crossings. This evaluator does not prove that curve starts and arrow tips attach to their declared source/target boundaries.' },
    policy };
}

function invalid(message) { throw Object.assign(new TypeError(message), { code: 'AIG_CURVE_QUALITY_INVALID_GEOMETRY' }); }
function validateEnvelope(value) {
  if (!value || value.kind !== 'curve-geometry.v1' || !Array.isArray(value.nodes) || !Array.isArray(value.edges)) invalid('Expected curve-geometry.v1');
}
function validateShape(shape, owner, maxPolygonVertices) {
  if (shape?.type === 'ellipse' && [shape.cx, shape.cy, shape.rx, shape.ry].every(Number.isFinite) && shape.rx > 0 && shape.ry > 0) return shape;
  if (shape?.type === 'polygon' && shape.points?.length > maxPolygonVertices) throw new BudgetExceeded('maxPolygonVertices');
  if (shape?.type === 'polygon' && Array.isArray(shape.points) && shape.points.length >= 3 && shape.points.every(finitePoint)) return shape;
  if (shape?.type === 'path') throw new BudgetExceeded(`unsupportedNodePathShape:${owner}`);
  invalid(`Invalid shape: ${owner}`);
}
const finitePoint = point => point && Number.isFinite(point.x) && Number.isFinite(point.y);
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const interpolate = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
const cross = (a, b) => a.x * b.y - a.y * b.x;
const subtract = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
const quantize = (value, epsilon) => Math.round(value / epsilon);
const segmentBox = (a, b) => ({ x0: Math.min(a.x, b.x), x1: Math.max(a.x, b.x), y0: Math.min(a.y, b.y), y1: Math.max(a.y, b.y) });
function shapeBox(shape) {
  if (shape.type === 'ellipse') return { x0: shape.cx - shape.rx, x1: shape.cx + shape.rx, y0: shape.cy - shape.ry, y1: shape.cy + shape.ry };
  return unionBoxes(shape.points.map(point => segmentBox(point, point)));
}
function unionBoxes(boxes) {
  return boxes.reduce((a, b) => ({ x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) }));
}
const boxesOverlap = (a, b, epsilon) => Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > epsilon && Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) > epsilon;

function parsePath(path) {
  const token = /\s*,?\s*([MLCmlc]|[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][-+]?\d+)?)/gy;
  const tokens = [];
  let offset = 0;
  while (offset < path.length) {
    if (/^\s*$/.test(path.slice(offset))) break;
    token.lastIndex = offset;
    const match = token.exec(path);
    if (!match) invalid(`Unsupported or malformed curve path at ${offset}`);
    const value = /^[MLCmlc]$/.test(match[1]) ? match[1] : Number(match[1]);
    if (typeof value === 'number' && !Number.isFinite(value)) invalid('Non-finite path coordinate');
    tokens.push(value); offset = token.lastIndex;
  }
  const paths = [];
  let index = 0, command, current = { x: 0, y: 0 };
  while (index < tokens.length) {
    if (typeof tokens[index] === 'string') command = tokens[index++];
    if (!command) invalid('Curve must start with M');
    const upper = command.toUpperCase(), relative = command !== upper, count = upper === 'C' ? 6 : 2;
    const values = tokens.slice(index, index + count);
    if (values.length !== count || values.some(value => typeof value !== 'number')) invalid('Incomplete curve command');
    index += count;
    const point = i => ({ x: values[i] + (relative ? current.x : 0), y: values[i + 1] + (relative ? current.y : 0) });
    if (upper === 'M') { current = point(0); paths.push({ start: current, commands: [] }); command = relative ? 'l' : 'L'; }
    else {
      if (!paths.length) invalid('Curve must start with M');
      const end = point(count - 2);
      paths.at(-1).commands.push(upper === 'L' ? { type: 'L', end } : { type: 'C', first: point(0), second: point(2), end });
      current = end;
    }
  }
  if (!paths.length || paths.some(item => !item.commands.length)) invalid('Curve has no drawable segments');
  return paths;
}
function splitCubic([a, b, c, d]) {
  const ab = interpolate(a, b, 0.5), bc = interpolate(b, c, 0.5), cd = interpolate(c, d, 0.5);
  const abc = interpolate(ab, bc, 0.5), bcd = interpolate(bc, cd, 0.5), middle = interpolate(abc, bcd, 0.5);
  return [[a, ab, abc, middle], [middle, bcd, cd, d]];
}
function pointSegmentDistance(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y, square = dx * dx + dy * dy;
  return distance(p, interpolate(a, b, square ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / square)) : 0));
}
function polygonContains(point, vertices, epsilon) {
  let inside = false;
  for (let i = 0, j = vertices.length - 1; i < vertices.length; j = i++) {
    const a = vertices[j], b = vertices[i];
    if (pointSegmentDistance(point, a, b) <= epsilon) return false;
    if ((a.y > point.y) !== (b.y > point.y) && point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}
function segmentEntersShape(a, b, shape, epsilon) {
  if (shape.type === 'ellipse') {
    const p = { x: (a.x - shape.cx) / shape.rx, y: (a.y - shape.cy) / shape.ry };
    const q = { x: (b.x - shape.cx) / shape.rx, y: (b.y - shape.cy) / shape.ry };
    return pointSegmentDistance({ x: 0, y: 0 }, p, q) < 1 - epsilon / Math.max(shape.rx, shape.ry);
  }
  const points = shape.points;
  if (polygonContains(a, points, epsilon) || polygonContains(b, points, epsilon)) return true;
  const parameters = [0, 1];
  for (let i = 0; i < points.length; i++) {
    const hit = segmentIntersection(a, b, points[i], points[(i + 1) % points.length], epsilon);
    if (hit?.kind === 'point') parameters.push(hit.t);
    else if (hit?.kind === 'overlap') parameters.push(...hit.interval);
  }
  parameters.sort((x, y) => x - y);
  const parameterEpsilon = epsilon / Math.max(distance(a, b), epsilon);
  for (let i = 1; i < parameters.length; i++) {
    if (parameters[i] - parameters[i - 1] > parameterEpsilon && polygonContains(interpolate(a, b, (parameters[i] + parameters[i - 1]) / 2), points, epsilon)) return true;
  }
  return false;
}
function classifyEndpointClip(segment, nodeId, shape, policy) {
  const atSource = segment.sourceStart && segment.source === nodeId;
  const atTarget = segment.targetEnd && segment.target === nodeId;
  if (!atSource && !atTarget) return null;
  const a = atSource ? segment.a : segment.b, b = atSource ? segment.b : segment.a;
  if (!pointInsideShape(a, shape, policy.epsilon)) return null;
  const intervals = shapeInteriorIntervals(a, b, shape, policy.epsilon);
  const length = distance(a, b), parameterEpsilon = policy.epsilon / Math.max(length, policy.epsilon);
  if (intervals.length !== 1 || intervals[0][0] > parameterEpsilon || intervals[0][1] >= 1 - parameterEpsilon) return null;
  const end = intervals[0][1], intrusionLength = end * length;
  if (intrusionLength > policy.endpointClipMaxLength) return null;
  // Distance to a closed boundary is 1-Lipschitz. Uniform samples plus half a
  // sample interval provide a conservative upper bound between samples, not a
  // point-only heuristic that could hide an excursion into the shape.
  let maximumDepth = 0;
  const samples = 8;
  for (let i = 0; i <= samples; i++) maximumDepth = Math.max(maximumDepth, boundaryDistanceUpper(interpolate(a, b, end * i / samples), shape));
  const depthUpperBound = maximumDepth + intrusionLength / (2 * samples);
  if (depthUpperBound > policy.endpointClipMaxDepth) return null;
  return { endpoint: atSource ? 'source' : 'target', intrusionLength, depthUpperBound };
}
function pointInsideShape(point, shape, epsilon) {
  if (shape.type === 'polygon') return polygonContains(point, shape.points, epsilon);
  return Math.hypot((point.x - shape.cx) / shape.rx, (point.y - shape.cy) / shape.ry) < 1 - epsilon / Math.max(shape.rx, shape.ry);
}
function boundaryDistanceUpper(point, shape) {
  if (shape.type === 'polygon') return Math.min(...shape.points.map((a, i) => pointSegmentDistance(point, a, shape.points[(i + 1) % shape.points.length])));
  const radius = Math.hypot((point.x - shape.cx) / shape.rx, (point.y - shape.cy) / shape.ry);
  // A radial boundary point may not be the closest ellipse point; its distance
  // is an upper bound, which is safe for this narrow classification.
  return radius ? Math.abs(1 / radius - 1) * Math.hypot(point.x - shape.cx, point.y - shape.cy) : Math.min(shape.rx, shape.ry);
}
function shapeInteriorIntervals(a, b, shape, epsilon) {
  if (shape.type === 'ellipse') {
    const px = (a.x - shape.cx) / shape.rx, py = (a.y - shape.cy) / shape.ry;
    const dx = (b.x - a.x) / shape.rx, dy = (b.y - a.y) / shape.ry;
    const quadratic = dx * dx + dy * dy, linear = 2 * (px * dx + py * dy), constant = px * px + py * py - 1;
    const discriminant = linear * linear - 4 * quadratic * constant;
    if (!(quadratic > 0) || discriminant <= 0) return [];
    const root = Math.sqrt(discriminant);
    const start = Math.max(0, (-linear - root) / (2 * quadratic)), end = Math.min(1, (-linear + root) / (2 * quadratic));
    return end > start ? [[start, end]] : [];
  }
  const parameters = [0, 1];
  for (let i = 0; i < shape.points.length; i++) {
    const hit = segmentIntersection(a, b, shape.points[i], shape.points[(i + 1) % shape.points.length], epsilon);
    if (hit?.kind === 'point') parameters.push(hit.t);
    else if (hit?.kind === 'overlap') parameters.push(...hit.interval);
  }
  parameters.sort((left, right) => left - right);
  const intervals = [], parameterEpsilon = epsilon / Math.max(distance(a, b), epsilon);
  for (let i = 1; i < parameters.length; i++) {
    const start = parameters[i - 1], end = parameters[i];
    if (end - start <= parameterEpsilon || !polygonContains(interpolate(a, b, (start + end) / 2), shape.points, epsilon)) continue;
    if (intervals.length && start - intervals.at(-1)[1] <= parameterEpsilon) intervals.at(-1)[1] = end;
    else intervals.push([start, end]);
  }
  return intervals;
}
function polygonIntersectsShape(points, shape, epsilon) {
  for (let i = 0; i < points.length; i++) if (segmentEntersShape(points[i], points[(i + 1) % points.length], shape, epsilon)) return true;
  const contained = shape.type === 'ellipse' ? [{ x: shape.cx, y: shape.cy }] : shape.points;
  return contained.some(point => polygonContains(point, points, epsilon));
}
function segmentIntersection(a, b, c, d, epsilon) {
  const r = subtract(b, a), s = subtract(d, c), offset = subtract(c, a);
  const denominator = cross(r, s), lr = Math.hypot(r.x, r.y), ls = Math.hypot(s.x, s.y);
  if (lr <= epsilon || ls <= epsilon) return null;
  if (Math.abs(denominator) <= epsilon * Math.max(lr, ls)) {
    if (Math.abs(cross(offset, r)) > epsilon * lr) return null;
    const dot = p => (p.x * r.x + p.y * r.y) / (lr * lr);
    const t0 = dot(offset), t1 = dot(subtract(d, a));
    const low = Math.max(0, Math.min(t0, t1)), high = Math.min(1, Math.max(t0, t1));
    if ((high - low) * lr > epsilon) return { kind: 'overlap', interval: [low, high] };
    if (high + epsilon / lr >= low) return { kind: 'point', point: interpolate(a, b, (low + high) / 2), t: (low + high) / 2 };
    return null;
  }
  const t = cross(offset, s) / denominator, u = cross(offset, r) / denominator;
  if (t < -epsilon / lr || t > 1 + epsilon / lr || u < -epsilon / ls || u > 1 + epsilon / ls) return null;
  return { kind: 'point', point: interpolate(a, b, Math.max(0, Math.min(1, t))), t: Math.max(0, Math.min(1, t)) };
}
function localRays(segment, point, epsilon) {
  const { points, index, a, b } = segment;
  if (distance(point, a) <= epsilon * 8) return index ? [subtract(points[index - 1], point), subtract(b, point)] : [subtract(b, point)];
  if (distance(point, b) <= epsilon * 8) return index + 2 < points.length ? [subtract(a, point), subtract(points[index + 2], point)] : [subtract(a, point)];
  return [subtract(a, point), subtract(b, point)];
}
function transverseAt(a, b, point, epsilon) {
  const raysA = localRays(a, point, epsilon), raysB = localRays(b, point, epsilon);
  if (raysA.length !== 2 || raysB.length !== 2) return false;
  const rays = [...raysA.map(vector => ({ vector, owner: 0 })), ...raysB.map(vector => ({ vector, owner: 1 }))]
    .sort((left, right) => Math.atan2(left.vector.y, left.vector.x) - Math.atan2(right.vector.y, right.vector.x));
  for (let i = 0; i < rays.length; i++) {
    const next = rays[(i + 1) % rays.length];
    if (rays[i].owner === next.owner) return false;
    const first = rays[i].vector, second = next.vector;
    if (Math.abs(cross(first, second)) <= epsilon * Math.max(Math.hypot(first.x, first.y), Math.hypot(second.x, second.y))) return false;
  }
  return true;
}
