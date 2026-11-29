import test from 'node:test';
import assert from 'node:assert/strict';
import { routeVisible } from '../../tools/research/aig_fast_layout/core_visibility.mjs';
import { normalizeOptions } from '../../tools/research/aig_fast_layout/core_graph.mjs';
import { layoutMeasuredDag } from '../../tools/research/aig_fast_layout/layout.mjs';
import { evaluateCurveQuality } from '../../tools/research/aig_fast_layout/quality.mjs';

const freeze = value => { if (value && typeof value === 'object') { Object.freeze(value); Object.values(value).forEach(freeze); } return value; };
const options = extra => ({ ...normalizeOptions({ portalPolicy: 'rank-plane' }), routingPolicy: 'visible-taut', ...extra });
const cubicCount = geometry => geometry.edges.reduce((n, e) => n + e.paths.reduce((m, p) => m + (p.match(/C/g) || []).length, 0), 0);
const circle = (id, x, y, radius) => ({ id, center: { x, y }, x: x - radius, y: y - radius,
  width: radius * 2, height: radius * 2, labels: [], shapes: [{ type: 'ellipse', cx: x, cy: y, rx: radius, ry: radius }] });

function fixture(blocked = false, offset = 0, suffix = '') {
  // In the blocked case the slanted direct line remains right of the obstacle
  // at the rank center, but enters its lower semicircle before that plane.
  // Thus the portal succeeds and the whole-shape test triggers taut fallback.
  const sx = offset + (blocked ? 42 : 50), tx = offset + (blocked ? 182 : 50);
  const ox = offset + (blocked ? 90 : 20), dx = offset + (blocked ? 114 : 50), radius = blocked ? 20 : 5;
  const id = name => name + suffix, point = (x, y) => ({ x, y });
  const source = circle(id('a'), sx, 160, 5), target = circle(id('b'), tx, 20, 5), obstacle = circle(id('o'), ox, 90, radius);
  const nodes = [{ index: 0, id: source.id, rank: 0, x: sx, y: 160, width: 10, height: 10, dummy: false },
    { index: 1, id: target.id, rank: 2, x: tx, y: 20, width: 10, height: 10, dummy: false },
    { index: 2, id: obstacle.id, rank: 1, x: ox, y: 90, width: radius * 2, height: radius * 2, dummy: false },
    { index: 3, id: id('@dummy'), rank: 1, x: dx, y: 90, width: 2, height: 0, dummy: true }];
  const logical = { original: { id: id('edge'), source: source.id, target: target.id, slot: 0, inverted: false }, source: 0, target: 1, chain: [0, 3, 1] };
  const graph = { nodes, layers: [[0], [2, 3], [1]], rowHeights: [40, 40, 40], logicalEdges: [logical] };
  const points = [point(sx, 154.999), point(sx, 140), point(dx, 110), point(dx, 70), point(tx, 40), point(tx, 31.5)];
  const text = p => `${p.x},${p.y}`; let path = `M${text(points[0])}`;
  for (let i = 1; i < points.length; i++) { const a = points[i - 1], b = points[i], h = (a.y - b.y) * .45;
    path += ` C${text(point(a.x, a.y - h))} ${text(point(b.x, b.y + h))} ${text(b)}`; }
  const edge = { id: logical.original.id, source: source.id, target: target.id, paths: [path], labels: [],
    arrows: [{ type: 'polygon', points: [point(tx, 25), point(tx + 3.25, 31.5), point(tx - 3.25, 31.5)] }] };
  return { graph, geometry: { kind: 'curve-geometry.v1', bounds: { width: offset + 240, height: 190 }, nodes: [source, target, obstacle], edges: [edge] } };
}
function combine(first, second) {
  const shift = first.graph.nodes.length;
  return { graph: { nodes: [...first.graph.nodes, ...second.graph.nodes.map(n => ({ ...n, index: n.index + shift }))],
    layers: first.graph.layers.map((layer, rank) => [...layer, ...second.graph.layers[rank].map(i => i + shift)]),
    rowHeights: [...first.graph.rowHeights], logicalEdges: [...first.graph.logicalEdges, ...second.graph.logicalEdges.map(e =>
      ({ ...e, source: e.source + shift, target: e.target + shift, chain: e.chain.map(i => i + shift) }))] },
  geometry: { ...first.geometry, bounds: second.geometry.bounds, nodes: [...first.geometry.nodes, ...second.geometry.nodes], edges: [...first.geometry.edges, ...second.geometry.edges] } };
}

test('visible-taut accepts a certified direct long line without initializing or calling taut', () => {
  const f = fixture(), control = fixture();
  const stats = routeVisible(f.geometry, f.graph, options({ maxTautWork: 0 }), () => {});
  routeVisible(control.geometry, control.graph, options({ routingPolicy: 'visible-portal' }), () => {});
  assert.deepEqual(f.geometry, control.geometry);
  assert.equal(stats.visibilityAcceptedLong, 1); assert.equal(stats.visibilityIndexBuilds, 1);
  assert.equal(stats.visibleTautFallbackAttempts, 0); assert.equal(stats.visibleTautFallbackAccepted, 0);
  assert.equal(stats.visibleTautRouterBuilds, 0); assert.equal(stats.tautAttempts, undefined);
  assert.equal(cubicCount(f.geometry), 1); assert.match(stats.visibilityPolicy, /direct rays first/);
});

test('a portal-compatible but obstructed direct line uses the shared-index taut fallback atomically', () => {
  const f = fixture(true), before = structuredClone(f.geometry), graphBefore = JSON.stringify(f.graph);
  freeze(f.graph); freeze(f.geometry.nodes);
  const stats = routeVisible(f.geometry, f.graph, options(), () => {});
  assert.equal(stats.visibilityAttemptsLong, 1); assert.equal(stats.visibilityAcceptedLong, 0);
  assert.equal(stats.visibilityRejectedPortal, 0); assert.equal(stats.visibilityRejectedPath, 1);
  assert.equal(stats.visibleTautFallbackAttempts, 1); assert.equal(stats.visibleTautFallbackAccepted, 1);
  assert.equal(stats.tautAccepted, 1); assert.equal(stats.visibleTautRouterBuilds, 1); assert.equal(stats.visibilityIndexBuilds, 1);
  assert.equal(stats.visibilityCubicSegmentsSaved, cubicCount(before) - cubicCount(f.geometry));
  assert.notDeepEqual(f.geometry.edges[0].paths, before.edges[0].paths);
  assert.deepEqual(f.geometry.edges[0].arrows, before.edges[0].arrows); assert.deepEqual(f.geometry.nodes, before.nodes);
  assert.equal(JSON.stringify(f.graph), graphBefore);
  const quality = evaluateCurveQuality(f.geometry, { tolerance: .001 });
  assert.equal(quality.incomplete, false); assert.equal(quality.curveNodeCollisionCount, 0); assert.equal(quality.arrowNodeCollisionCount, 0);
});

test('lazy taut initialization does not bypass direct attempts on subsequent long edges', () => {
  const f = combine(fixture(true), fixture(false, 400, '2')), before = structuredClone(f.geometry);
  const stats = routeVisible(f.geometry, f.graph, options(), () => {});
  assert.equal(stats.visibilityAttemptsLong, 2); assert.equal(stats.visibilityAcceptedLong, 1);
  assert.equal(stats.visibleTautRouterBuilds, 1); assert.equal(stats.visibleTautFallbackAttempts, 1);
  assert.equal(stats.tautAttempts, 1); assert.equal((f.geometry.edges[1].paths[0].match(/C/g) || []).length, 1);
  assert.equal(stats.visibilityCubicSegmentsSaved, cubicCount(before) - cubicCount(f.geometry));
});

test('portal rejection also gets a bounded taut attempt and existing visible-portal remains unchanged', () => {
  const f = fixture(true), old = fixture(true), before = structuredClone(f.geometry);
  const stats = routeVisible(f.geometry, f.graph, options({ portalPolicy: 'row-slab' }), () => {});
  assert.equal(stats.visibilityRejectedPortal, 1); assert.equal(stats.visibleTautFallbackAccepted, 1);
  const unchanged = routeVisible(old.geometry, old.graph, options({ routingPolicy: 'visible-portal', portalPolicy: 'row-slab' }), () => {});
  assert.deepEqual(old.geometry, before); assert.equal(unchanged.visibleTautFallbackAttempts, undefined); assert.equal(unchanged.tautAttempts, undefined);
  const originalTaut = fixture(true), tautStats = routeVisible(originalTaut.geometry, originalTaut.graph, options({ routingPolicy: 'taut' }), () => {});
  assert.deepEqual(originalTaut.geometry, f.geometry); assert.equal(tautStats.visibilityAttemptsLong, 0);
});

test('local and shared search quotas preserve original paths and report truthful fallback statistics', () => {
  const f = fixture(true), before = structuredClone(f.geometry);
  const local = routeVisible(f.geometry, f.graph, options({ maxTautRouteWork: 0 }), () => {});
  assert.equal(local.tautRouteBudgetFallback, 1); assert.equal(local.visibleTautFallbackAccepted, 0);
  assert.equal(local.visibilityCubicSegmentsSaved, 0); assert.deepEqual(f.geometry, before);
  const many = combine(fixture(true), fixture(true, 400, '2')), prior = structuredClone(many.geometry);
  const total = routeVisible(many.geometry, many.graph, options({ maxTautWork: 0 }), () => {});
  assert.equal(total.visibleTautFallbackAttempts, 2); assert.equal(total.visibleTautRouterBuilds, 1);
  assert.equal(total.tautSearchTruncated, true); assert.equal(total.tautSearchTruncatedReason, 'maxTautWork');
  assert.equal(total.tautSkippedSearchBudget, 1); assert.equal(total.visibleTautFallbackAccepted, 0);
  assert.deepEqual(many.geometry, prior);
});

test('hard failures retain the original exception and cannot partially replace the failed edge', () => {
  const f = fixture(true), before = structuredClone(f.geometry);
  const cause = new Error('original nested provider context'), sentinel = new Error('taut preparation hard budget', { cause });
  assert.throws(() => routeVisible(f.geometry, f.graph, options(), () => {
    if (new Error().stack.includes('core_taut_routing.mjs')) throw sentinel;
  }), error => error === sentinel && error.cause === cause);
  assert.deepEqual(f.geometry, before);
});

test('parallel long edges are skipped before the fallback router is built', () => {
  const f = fixture(true), original = f.graph.logicalEdges[0];
  f.graph.logicalEdges.push({ ...original, original: { ...original.original, id: 'duplicate-slot', slot: 1 } });
  f.geometry.edges.push({ ...structuredClone(f.geometry.edges[0]), id: 'duplicate-slot' });
  const before = structuredClone(f.geometry), stats = routeVisible(f.geometry, f.graph, options(), () => {});
  assert.equal(stats.visibilitySkippedParallel, 2); assert.equal(stats.visibleTautRouterBuilds, 0);
  assert.equal(stats.visibleTautFallbackAttempts, 0); assert.deepEqual(f.geometry, before);
});

test('the actual measured-DAG pipeline remains immutable and deterministic under input permutations', () => {
  const measured = (id, level) => ({ id, level, kind: level ? 'and' : 'pi', width: 20, height: 16,
    shapes: [{ type: 'ellipse', cx: 0, cy: 0, rx: 10, ry: 8 }], labels: [] });
  const wire = (id, source, target, slot = 0) => ({ id, source, target, slot, inverted: false });
  const input = freeze({ nodes: [measured('a', 0), measured('b', 0), measured('c', 1), measured('d', 2), measured('e', 3)],
    edges: [wire('ac', 'a', 'c'), wire('bc', 'b', 'c', 1), wire('cd', 'c', 'd'), wire('ad', 'a', 'd', 1), wire('de', 'd', 'e'), wire('be', 'b', 'e', 1)] });
  const before = JSON.stringify(input), policy = { routingPolicy: 'visible-taut', portalPolicy: 'rank-plane' };
  const first = layoutMeasuredDag(input, policy), second = layoutMeasuredDag({ nodes: [...input.nodes].reverse(), edges: [...input.edges].reverse() }, policy);
  assert.deepEqual(first.geometry, second.geometry); assert.deepEqual(first.stats, second.stats); assert.equal(JSON.stringify(input), before);
  assert.equal(normalizeOptions({}).routingPolicy, 'visible');
});
