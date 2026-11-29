import { FastLayoutError, FAST_LAYOUT_DEFAULTS } from './core_graph.mjs';
import { bounds, segmentInsideShape, triangleInsideShape } from './core_curve_geometry.mjs';
import { createSourceRayIndex } from './core_source_rays.mjs';

// Independent, restricted implementation of the shortest-polyline then smooth
// approach studied in Graphviz 16.1.0 lib/pathplan/shortest.c and route.c, commit
// e41c710710be080ad37af1b51c6e2f8beffa9ee5. No upstream source is copied.
// This is a monotone horizontal-portal funnel, not Graphviz's triangulator or
// general polygon/spline router. Restarting the funnel can rescan portals;
// explicit per-route and shared search quotas bound that work (not O(n) claimed).
const finitePoint = p => p && Number.isFinite(p.x) && Number.isFinite(p.y);
const same = (a, b) => a.x === b.x && a.y === b.y;
const distance = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
const mix = (a, b, t) => ({ x: (1 - t) * a.x + t * b.x, y: (1 - t) * a.y + t * b.y });
const pointText = p => `${p.x},${p.y}`;
const round4 = x => Number(x.toFixed(4));
function invalid(message, diagnostic = {}) { throw new FastLayoutError('AIG_FAST_TAUT_INPUT', message, diagnostic); }

/** Euclidean shortest polyline through ordered horizontal intervals, in their
 * piecewise-linear corridor. Supports zero-width gates and intersects same-y
 * gates. Each committed support strictly advances; comparisons have no fuzzy
 * tie relaxation. Returned data is independent of caller-owned point objects. */
export function stringPullPortals(start, end, portals, tick = () => {}) {
  if (!finitePoint(start) || !finitePoint(end) || !(start.y > end.y) || !Array.isArray(portals)) invalid('Invalid monotone funnel endpoints');
  const gates = [{ y: start.y, left: start.x, right: start.x }];
  for (const portal of [...portals, { y: end.y, left: end.x, right: end.x }]) {
    tick();
    if (!portal || ![portal.y, portal.left, portal.right].every(Number.isFinite) || portal.left > portal.right ||
      portal.y > gates.at(-1).y || portal.y < end.y) invalid('Invalid ordered funnel portal');
    if (portal.y === gates.at(-1).y) {
      const previous = gates.at(-1);
      previous.left = Math.max(previous.left, portal.left); previous.right = Math.min(previous.right, portal.right);
      if (previous.left > previous.right) invalid('Same-height portals have no common interval');
    } else gates.push({ ...portal });
  }
  const points = [{ ...start }];
  let apex = { ...start }, apexIndex = 0, lower = -Infinity, upper = Infinity;
  let leftSupport = null, rightSupport = null, portalVisits = 0, apexCommits = 0;
  for (let index = 1; index < gates.length;) {
    tick(); portalVisits++;
    const gate = gates[index], dy = apex.y - gate.y;
    const nextLower = (gate.left - apex.x) / dy, nextUpper = (gate.right - apex.x) / dy;
    if (!(dy > 0) || !Number.isFinite(nextLower) || !Number.isFinite(nextUpper)) invalid('Funnel slope arithmetic is not finite');
    const support = nextLower > upper ? rightSupport : nextUpper < lower ? leftSupport : null;
    if (support) {
      if (support.index <= apexIndex || support.index >= index) invalid('Funnel support did not advance');
      apex = { x: support.x, y: gates[support.index].y }; apexIndex = support.index;
      points.push(apex); apexCommits++;
      lower = -Infinity; upper = Infinity; leftSupport = null; rightSupport = null;
      index = apexIndex + 1;
      continue;
    }
    // Equal directions retain the farther supporting gate, avoiding artificial
    // collinear corners when a later constraint eventually closes the funnel.
    if (nextLower >= lower) { lower = nextLower; leftSupport = { index, x: gate.left }; }
    if (nextUpper <= upper) { upper = nextUpper; rightSupport = { index, x: gate.right }; }
    index++;
  }
  if (!same(points.at(-1), end)) points.push({ ...end });
  return { points, portalCount: gates.length, portalVisits, apexCommits };
}

export function createTautRouter(graph, geometry, requested, totalTick, queryBox, sharedSourceRays) {
  const options = { ...FAST_LAYOUT_DEFAULTS, ...requested };
  for (const key of ['maxTautRouteWork', 'maxTautWork']) if (!Number.isSafeInteger(options[key]) || options[key] < 0) invalid(`Invalid ${key}`);
  for (const key of ['tautCornerRadius', 'tautPortalInset', 'visibilityCellSize']) if (!Number.isFinite(options[key]) ||
    (key === 'tautCornerRadius' ? options[key] < 0 : options[key] <= 0)) invalid(`Invalid ${key}`);
  if (typeof totalTick !== 'function' || typeof queryBox !== 'function' || !geometry || !Array.isArray(geometry.nodes) ||
    !Array.isArray(geometry.edges) || !Number.isFinite(geometry.bounds?.width) || !Number.isFinite(geometry.bounds?.height) ||
    geometry.bounds.width <= 0 || geometry.bounds.height <= 0) invalid('Taut router requires a shared shape index and finite canvas');
  const lanes = buildLanes(graph, totalTick);
  const pairs = new Map(), originalIds = new Set();
  for (const logical of graph.logicalEdges) {
    totalTick();
    if (!logical.original || typeof logical.original.id !== 'string' || originalIds.has(logical.original.id)) invalid('Missing or duplicate logical edge');
    originalIds.add(logical.original.id);
    const key = JSON.stringify([logical.original.source, logical.original.target]);
    pairs.set(key, (pairs.get(key) || 0) + 1);
  }
  const sourceRays = sharedSourceRays || createSourceRayIndex(geometry, totalTick);
  const routeLimit = Symbol('taut route quota'), searchLimit = Symbol('taut search quota');
  const stats = { tautAttempts: 0, tautAccepted: 0, tautSkippedShort: 0, tautSkippedParallel: 0,
    tautRejectedTemplate: 0, tautRejectedPortal: 0, tautRejectedCollision: 0, tautRejectedArrow: 0,
    tautRejectedSourceRay: 0, tautRejectedBounds: 0, tautPortals: 0, tautPortalVisits: 0,
    tautNecessaryCorners: 0, tautAcceptedNecessaryCorners: 0, tautRoundedCorners: 0, tautCornerPortalFallback: 0, tautCornerCollisionFallback: 0,
    tautStraightChecks: 0, tautHullChecks: 0, tautCubicSegmentsSaved: 0,
    tautRouteBudgetFallback: 0, tautSkippedSearchBudget: 0, tautSearchTruncated: false,
    tautSearchTruncatedReason: null, tautSearchWork: 0, tautSearchWorkLimit: options.maxTautWork,
    tautRouteWorkLimit: options.maxTautRouteWork, tautFallbackExamples: [],
    tautPolicy: 'Shortest in the inner row-slab corridor after symmetric min(radius, laneWidth/4) corner reserve and numeric inset; fixed anchors/stubs/arrows; corners certified in the outer corridor',
    tautCornerCountScope: 'tautNecessaryCorners includes attempted routes; tautAcceptedNecessaryCorners and tautRoundedCorners include only completed replacements',
    tautCornerReserveRadius: options.tautCornerRadius, tautNumericPortalInset: options.tautPortalInset };
  const reject = (key, id) => { stats[key]++; if (stats.tautFallbackExamples.length < 12) stats.tautFallbackExamples.push({ edgeId: id, reason: key }); return null; };

  function tryEdge(logical, oldEdge, { includeSplineSeed = false } = {}) {
    stats.tautAttempts++;
    if (stats.tautSearchTruncated) { stats.tautSkippedSearchBudget++; return null; }
    let routeWork = 0;
    const tick = (amount = 1) => {
      totalTick(amount); routeWork += amount; stats.tautSearchWork += amount;
      if (stats.tautSearchWork > options.maxTautWork) throw searchLimit;
      if (routeWork > options.maxTautRouteWork) throw routeLimit;
    };
    const id = logical?.original?.id;
    try {
      tick();
      if (!logical?.original || !originalIds.has(id) || !oldEdge || oldEdge.id !== id ||
        oldEdge.source !== logical.original.source || oldEdge.target !== logical.original.target) invalid('Taut route identity mismatch', { edgeId: id });
      if (!Array.isArray(logical.chain) || logical.chain.length < 3) { stats.tautSkippedShort++; return null; }
      if (pairs.get(JSON.stringify([oldEdge.source, oldEdge.target])) !== 1) { stats.tautSkippedParallel++; return null; }
      const source = graph.nodes[logical.chain[0]], target = graph.nodes[logical.chain.at(-1)];
      if (!source || !target || source.dummy || target.dummy || source.id !== oldEdge.source || target.id !== oldEdge.target ||
        target.rank - source.rank + 1 !== logical.chain.length || logical.source !== logical.chain[0] || logical.target !== logical.chain.at(-1)) {
        invalid('Taut route has an invalid proper chain', { edgeId: id });
      }
      const old = readCorridor(oldEdge, tick);
      if (!old) return reject('tautRejectedTemplate', id);
      const start = old.points[0], end = old.points.at(-1);
      const sourceStub = { x: start.x, y: round4(Math.min(start.y, source.y - graph.rowHeights[source.rank] / 2)) };
      const targetStub = { x: end.x, y: round4(Math.max(end.y, target.y + graph.rowHeights[target.rank] / 2)) };
      if (!(sourceStub.y > targetStub.y) || (!same(start, sourceStub) && !same(old.points[1], sourceStub)) ||
        (!same(end, targetStub) && !same(old.points.at(-2), targetStub))) return reject('tautRejectedTemplate', id);
      const gates = [{ y: sourceStub.y, left: sourceStub.x, right: sourceStub.x }], inner = [];
      for (let i = 1; i + 1 < logical.chain.length; i++) {
        tick();
        const index = logical.chain[i], node = graph.nodes[index], lane = lanes.get(index);
        if (!node?.dummy || node.rank !== source.rank + i || !lane) invalid('Taut route has a missing intermediate dummy', { edgeId: id });
        const guard = 64 * Number.EPSILON * Math.max(1, Math.abs(node.x),
          Number.isFinite(lane.left) ? Math.abs(lane.left) : 0, Number.isFinite(lane.right) ? Math.abs(lane.right) : 0);
        // Infinite outside lanes are clipped only to the existing canvas.
        const left = Math.max(0, Number.isFinite(lane.left) ? lane.left + guard : 0);
        const right = Math.min(geometry.bounds.width, Number.isFinite(lane.right) ? lane.right - guard : geometry.bounds.width);
        // A shortest path on a concave outer wall cannot generally be rounded
        // by cutting its corner. Reserve space first, solve that INNER corridor
        // exactly, then certify each round against the unchanged OUTER walls.
        // Radius zero removes this reserve (numeric separation remains).
        const inset = options.tautPortalInset + Math.min(options.tautCornerRadius, (right - left) / 4);
        if (!(left + inset < right - inset)) return reject('tautRejectedPortal', id);
        for (const y of lane.highY === lane.lowY ? [lane.highY] : [lane.highY, lane.lowY]) {
          tick();
          if (y > gates.at(-1).y || y < targetStub.y) return reject('tautRejectedPortal', id);
          gates.push({ y, left, right }); inner.push({ y, left: left + inset, right: right - inset });
        }
      }
      gates.push({ y: targetStub.y, left: targetStub.x, right: targetStub.x });
      const pulled = stringPullPortals(sourceStub, targetStub, inner, tick), points = pulled.points;
      stats.tautPortals += pulled.portalCount; stats.tautPortalVisits += pulled.portalVisits;
      stats.tautNecessaryCorners += Math.max(0, points.length - 2);
      if (![start, end, ...points].every(withinBounds)) return reject('tautRejectedBounds', id);
      // First prove the complete sharp path. A failed rounded corner may fall
      // back only to this already checked polyline, never an unchecked chord.
      for (let i = 1; i < points.length; i++) {
        tick();
        if (!hullInCorridor([points[i - 1], points[i - 1], points[i]], gates, tick)) return reject('tautRejectedPortal', id);
        if (sourceRays.blocks(oldEdge.source, id, points[i - 1], points[i], tick)) return reject('tautRejectedSourceRay', id);
        if (!clearLine(points[i - 1], points[i], tick)) return reject('tautRejectedCollision', id);
      }
      if (!clearLine(start, sourceStub, tick) || !clearLine(targetStub, end, tick)) return reject('tautRejectedCollision', id);
      for (const arrow of oldEdge.arrows) {
        tick();
        if (arrow.type !== 'polygon' || arrow.points.length !== 3 || !arrow.points.every(finitePoint)) return reject('tautRejectedTemplate', id);
        if (!arrow.points.every(withinBounds)) return reject('tautRejectedBounds', id);
        if (!clearHull(arrow.points, tick)) return reject('tautRejectedArrow', id);
      }
      const commands = [];
      const line = (a, b) => { if (!same(a, b)) commands.push({ start: a, end: b }); };
      line(start, sourceStub);
      let cursor = sourceStub, rounded = 0;
      for (let i = 1; i + 1 < points.length; i++) {
        tick();
        const previous = points[i - 1], corner = points[i], next = points[i + 1];
        const before = distance(previous, corner), after = distance(corner, next);
        const retreat = Math.min(options.tautCornerRadius, before / 4, after / 4);
        if (!(retreat > 0)) { line(cursor, corner); cursor = corner; continue; }
        const enter = mix(corner, previous, retreat / before), exit = mix(corner, next, retreat / after);
        const hull = [enter, corner, exit];
        if (!hull.every(withinBounds) || !hullInCorridor(hull, gates, tick)) {
          stats.tautCornerPortalFallback++; line(cursor, corner); cursor = corner; continue;
        }
        if (!clearHull(hull, tick)) { stats.tautCornerCollisionFallback++; line(cursor, corner); cursor = corner; continue; }
        line(cursor, enter); commands.push({ start: enter, control: corner, end: exit }); cursor = exit; rounded++;
      }
      line(cursor, targetStub); line(targetStub, end);
      let path = `M${pointText(start)}`;
      for (const command of commands) {
        tick();
        const first = command.control ? mix(command.start, command.control, 2 / 3) : command.start;
        const second = command.control ? mix(command.end, command.control, 2 / 3) : command.end;
        // All straight pieces are subsets of the proved sharp path. Rounded
        // cubics lie in their proved quadratic hull; no quantization is applied.
        path += ` C${pointText(first)} ${pointText(second)} ${pointText(command.end)}`;
      }
      const replacement = { paths: [path] };
      if (includeSplineSeed && oldEdge.arrows.length === 1) {
        // This is only a fitting guide. Removing the row stubs must not be
        // mistaken for a clearance proof: the spline adapter independently
        // certifies every final cubic and its newly oriented arrow.
        const guide = [start, ...points.slice(1, -1), oldEdge.arrows[0].points[0]];
        tick(guide.length);
        replacement.splineSeed = { points: guide.filter((point, index) => !index || !same(point, guide[index - 1]))
          .map(point => ({ ...point })) };
      }
      stats.tautAccepted++; stats.tautAcceptedNecessaryCorners += Math.max(0, points.length - 2); stats.tautRoundedCorners += rounded;
      stats.tautCubicSegmentsSaved += old.cubicCount - commands.length;
      return replacement;
    } catch (error) {
      if (error === routeLimit) return reject('tautRouteBudgetFallback', id);
      if (error === searchLimit) {
        stats.tautSearchTruncated = true; stats.tautSearchTruncatedReason = 'maxTautWork'; return null;
      }
      throw error; // In particular, preserve the original hard global failure.
    }
  }
  function withinBounds(point) {
    return finitePoint(point) && point.x >= 0 && point.x <= geometry.bounds.width && point.y >= 0 && point.y <= geometry.bounds.height;
  }
  function clearLine(start, end, tick) {
    const extent = Math.max(Math.abs(start.x - end.x), Math.abs(start.y - end.y));
    const steps = Math.max(1, Math.ceil(extent / options.visibilityCellSize));
    if (!Number.isSafeInteger(steps)) invalid('Taut segment exceeds finite index range');
    let previous = start;
    for (let i = 1; i <= steps; i++) {
      tick(); const current = i === steps ? end : mix(start, end, i / steps);
      for (const node of queryBox(bounds([previous, current]), tick)) for (const shape of node.shapes) {
        tick(); stats.tautStraightChecks++;
        if (segmentInsideShape(previous, current, shape, tick)) return false;
      }
      previous = current;
    }
    return true;
  }
  function clearHull(hull, tick) {
    for (const node of queryBox(bounds(hull), tick)) for (const shape of node.shapes) {
      tick(); stats.tautHullChecks++;
      if (triangleInsideShape(hull, shape, tick)) return false;
    }
    return true;
  }
  return { stats, tryEdge };
}

function buildLanes(graph, tick) {
  if (!Array.isArray(graph?.nodes) || !Array.isArray(graph.layers) || !Array.isArray(graph.logicalEdges) ||
    !Array.isArray(graph.rowHeights) || graph.rowHeights.length !== graph.layers.length) invalid('Taut routing requires positioned proper rows');
  const lanes = new Map(), seen = new Set();
  for (let rank = 0; rank < graph.layers.length; rank++) {
    tick(); const layer = graph.layers[rank], height = graph.rowHeights[rank];
    if (!Array.isArray(layer) || !Number.isFinite(height) || height < 0) invalid('Invalid taut row', { rank });
    for (let position = 0; position < layer.length; position++) {
      tick(); const index = layer[position], node = graph.nodes[index], left = graph.nodes[layer[position - 1]], right = graph.nodes[layer[position + 1]];
      if (!Number.isSafeInteger(index) || !node || seen.has(index) || node.rank !== rank || !finitePoint(node) || !Number.isFinite(node.width) || node.width < 0) invalid('Invalid taut column', { rank, index });
      seen.add(index);
      if (left && (left.y !== node.y || !(left.x + left.width / 2 < node.x - node.width / 2))) invalid('Taut columns are not separated in order', { rank, index });
      if (!node.dummy) continue;
      if (right && (!finitePoint(right) || !Number.isFinite(right.width) || right.width < 0)) invalid('Invalid next taut column', { rank, index });
      lanes.set(index, { left: left ? (left.x + left.width / 2) / 2 + (node.x - node.width / 2) / 2 : -Infinity,
        right: right ? (node.x + node.width / 2) / 2 + (right.x - right.width / 2) / 2 : Infinity,
        highY: node.y + height / 2, lowY: node.y - height / 2 });
    }
  }
  if (seen.size !== graph.nodes.length) invalid('Taut rows do not cover the proper graph');
  return lanes;
}

function readCorridor(edge, tick) {
  if (!Array.isArray(edge.paths) || edge.paths.length !== 1 || typeof edge.paths[0] !== 'string' || !Array.isArray(edge.arrows) || !edge.arrows.length) return null;
  const path = edge.paths[0]; tick(Math.ceil(path.length / 32));
  const token = /\s*([MC]|[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*,?\s*/y;
  let offset = 0;
  const next = () => { token.lastIndex = offset; const match = token.exec(path); if (!match) return null; offset = token.lastIndex;
    return match[1] === 'M' || match[1] === 'C' ? match[1] : Number(match[1]); };
  const point = () => { const x = next(), y = next(); return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null; };
  if (next() !== 'M') return null;
  const start = point(); if (!start) return null;
  const points = [start]; let cubicCount = 0;
  while (offset < path.length) {
    tick(); if (next() !== 'C') return null;
    const first = point(), second = point(), end = point(); if (!first || !second || !end) return null;
    if (end.y > points.at(-1).y + 1e-4) return null;
    points.push(end); cubicCount++;
  }
  return cubicCount ? { points, cubicCount } : null;
}

// Between consecutive gate ordinates both corridor walls are linear. A
// triangle's cross-section is linear between its own vertex ordinates. Testing
// the union of these breakpoints therefore covers its entire convex hull,
// including horizontal/degenerate triangles, without point sampling.
function hullInCorridor(hull, gates, tick) {
  const high = Math.max(...hull.map(p => p.y)), low = Math.min(...hull.map(p => p.y));
  if (high > gates[0].y || low < gates.at(-1).y) return false;
  const locate = y => {
    let first = 0, last = gates.length - 1;
    while (first + 1 < last) { tick(); const middle = (first + last) >>> 1; if (gates[middle].y >= y) first = middle; else last = middle; }
    return first;
  };
  const breaks = hull.map(p => p.y);
  for (let i = locate(high); i < gates.length && gates[i].y >= low; i++) { tick(); if (gates[i].y <= high) breaks.push(gates[i].y); }
  for (const y of breaks) {
    tick(); const index = locate(y), a = gates[index], b = gates[index + 1];
    // Duplicate row gates have identical intervals; other equal-y gates are
    // disallowed by positioned row spacing / endpoint template checks.
    const t = a.y === b.y ? 0 : (a.y - y) / (a.y - b.y);
    const lower = (1 - t) * a.left + t * b.left, upper = (1 - t) * a.right + t * b.right;
    let min = Infinity, max = -Infinity;
    for (let side = 0; side < 3; side++) {
      const p = hull[side], q = hull[(side + 1) % 3];
      if (y < Math.min(p.y, q.y) || y > Math.max(p.y, q.y)) continue;
      if (p.y === q.y) { min = Math.min(min, p.x, q.x); max = Math.max(max, p.x, q.x); }
      else { const x = y === p.y ? p.x : y === q.y ? q.x : p.x + (q.x - p.x) * ((y - p.y) / (q.y - p.y)); min = Math.min(min, x); max = Math.max(max, x); }
    }
    if (!Number.isFinite(min) || !Number.isFinite(max) || min < lower || max > upper) return false;
  }
  return true;
}
