import test from 'node:test';
import assert from 'node:assert/strict';
import { createTautRouter, stringPullPortals } from '../../tools/research/aig_fast_layout/core_taut_routing.mjs';
import { normalizeOptions } from '../../tools/research/aig_fast_layout/core_graph.mjs';
import { evaluateCurveQuality } from '../../tools/research/aig_fast_layout/quality.mjs';

const point = (x, y) => ({ x, y });
const pathLength = points => points.slice(1).reduce((sum, p, i) => sum + Math.hypot(p.x - points[i].x, p.y - points[i].y), 0);
const freeze = value => { if (value && typeof value === 'object') { Object.freeze(value); Object.values(value).forEach(freeze); } return value; };
const near = (a, b, epsilon = 1e-8) => assert.ok(Math.abs(a - b) < epsilon, `${a} != ${b}`);

test('taut funnel retains only necessary nonlocal supporting corners', () => {
  const start = point(0, 100), end = point(0, 0);
  const portals = [{ y: 80, left: 10, right: 30 }, { y: 60, left: 40, right: 60 },
    { y: 40, left: -20, right: -10 }, { y: 20, left: 0, right: 20 }];
  const before = JSON.stringify(portals), result = stringPullPortals(start, end, freeze(portals));
  assert.deepEqual(result.points, [start, point(40, 60), point(-10, 40), point(0, 20), end]);
  near(pathLength(result.points), endpointOracle(start, end, portals));
  assert.equal(JSON.stringify(portals), before);
  assert.ok(result.portalVisits >= portals.length);
  const broad = portals.map(p => ({ ...p, left: -100, right: 100 }));
  assert.deepEqual(stringPullPortals(start, end, broad).points, [start, end]);
});

// Independent small-graph oracle: every shortest path bend lies at a portal
// endpoint. Enumerate visible endpoint pairs in a DAG and minimize length.
// This deliberately quadratic test oracle is never used by the router.
function endpointOracle(start, end, portals) {
  const vertices = [{ ...start, gate: -1 }, ...portals.flatMap((p, gate) =>
    [{ x: p.left, y: p.y, gate }, { x: p.right, y: p.y, gate }]), { ...end, gate: portals.length }];
  const cost = vertices.map(() => Infinity); cost[0] = 0;
  for (let i = 1; i < vertices.length; i++) for (let j = 0; j < i; j++) {
    const a = vertices[j], b = vertices[i]; if (a.gate >= b.gate) continue;
    let visible = true;
    for (let k = a.gate + 1; k < b.gate; k++) {
      const p = portals[k], t = (a.y - p.y) / (a.y - b.y), x = a.x + (b.x - a.x) * t;
      if (x < p.left - 1e-10 || x > p.right + 1e-10) { visible = false; break; }
    }
    if (visible) cost[i] = Math.min(cost[i], cost[j] + Math.hypot(b.x - a.x, b.y - a.y));
  }
  return cost.at(-1);
}

test('funnel lengths match an independent endpoint visibility oracle over varied monotone channels', () => {
  let seed = 192837;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
  for (let sample = 0; sample < 120; sample++) {
    const count = 2 + Math.floor(random() * 7), start = point(random() * 80 - 40, (count + 1) * 10), end = point(random() * 80 - 40, 0);
    const portals = Array.from({ length: count }, (_, i) => {
      const left = Math.floor(random() * 100 - 50); return { y: (count - i) * 10, left, right: left + 1 + Math.floor(random() * 40) };
    });
    const result = stringPullPortals(start, end, portals);
    near(pathLength(result.points), endpointOracle(start, end, portals), 1e-7);
    assert.ok(result.points.every((p, i) => !i || p.y < result.points[i - 1].y));
  }
});

test('same-height portals, collinear supports, narrow gates and hard quota failures terminate correctly', () => {
  const start = point(0, 100), end = point(0, 0);
  const duplicate = [{ y: 75, left: 0, right: 20 }, { y: 75, left: 10, right: 30 }, { y: 50, left: 20, right: 20 }];
  const merged = [{ y: 75, left: 10, right: 20 }, { y: 50, left: 20, right: 20 }];
  assert.deepEqual(stringPullPortals(start, end, duplicate).points, stringPullPortals(start, end, merged).points);
  assert.throws(() => stringPullPortals(start, end, [{ y: 50, left: 0, right: 1 }, { y: 50, left: 2, right: 3 }]),
    { code: 'AIG_FAST_TAUT_INPUT' });
  const sentinel = new Error('original quota'); let work = 0;
  assert.throws(() => stringPullPortals(start, end, merged, () => { if (++work > 3) throw sentinel; }), e => e === sentinel);
  for (const broken of [[{ y: 101, left: 0, right: 1 }], [{ y: 50, left: NaN, right: 1 }],
    [{ y: 50, left: 2, right: 1 }], [{ y: 50, left: 0, right: 1 }, { y: 60, left: 0, right: 1 }]]) {
    assert.throws(() => stringPullPortals(start, end, broken), { code: 'AIG_FAST_TAUT_INPUT' });
  }
});

function ellipse(id, x, y, radius) {
  return { id, x: x - radius, y: y - radius, width: 2 * radius, height: 2 * radius, center: { x, y },
    shapes: [{ type: 'ellipse', cx: x, cy: y, rx: radius, ry: radius }], labels: [] };
}
function fixture({ triangle = false, zeroHeight = false, noStems = false } = {}) {
  const source = ellipse('a', 50, 160, 5), target = ellipse('b', 50, 20, 5);
  if (triangle) for (const [node, sign] of [[source, -1], [target, 1]]) node.shapes = [{ type: 'polygon',
    points: [point(node.center.x, node.center.y + sign * 5), point(node.center.x - 5, node.center.y - sign * 5), point(node.center.x + 5, node.center.y - sign * 5)] }];
  const geometry = { kind: 'curve-geometry.v1', bounds: { width: 160, height: 190 }, nodes: [source, target], edges: [] };
  const nodes = [{ id: 'a', rank: 0, x: 50, y: 160, width: 10, height: 10, dummy: false },
    { id: 'b', rank: 4, x: 50, y: 20, width: 10, height: 10, dummy: false }];
  const layers = [[0]], chain = [0], rowHeights = [noStems ? 10 : 40, zeroHeight ? 0 : 10, 10, 10, noStems ? 10 : 40];
  const xs = [30, 80, 40], ys = [130, 100, 70];
  for (let i = 0; i < 3; i++) {
    const x = xs[i], y = ys[i], rank = i + 1, low = x - 10, high = x + 10, layer = [];
    for (const [id, cx, dummy] of [[`left${i}`, 2 * low - x - 1, false], [`dummy${i}`, x, true], [`right${i}`, 2 * high - x + 1, false]]) {
      const index = nodes.length; layer.push(index); nodes.push({ id, rank, x: cx, y, width: dummy ? 2 : 4, height: dummy ? 0 : 4, dummy });
      if (dummy) chain.push(index); else geometry.nodes.push(ellipse(id, cx, y, 2));
    }
    layers.push(layer);
  }
  layers.push([1]); chain.push(1);
  const logical = { original: { id: 'edge', source: 'a', target: 'b', slot: 0, inverted: false }, source: 0, target: 1, chain };
  const graph = { nodes, layers, rowHeights, logicalEdges: [logical] };
  const start = point(50, 154.999), sourceStub = point(50, noStems ? 154.999 : 140), targetStub = point(50, noStems ? 31.5 : 40), base = point(50, 31.5), tip = point(50, 25);
  const points = noStems ? [start] : [start, sourceStub];
  for (const index of chain.slice(1, -1)) { const node = nodes[index], half = rowHeights[node.rank] / 2;
    points.push(point(node.x, node.y + half)); if (half) points.push(point(node.x, node.y - half)); }
  points.push(targetStub); if (!noStems) points.push(base);
  const text = p => `${p.x},${p.y}`;
  let path = `M${text(start)}`;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i], h = (a.y - b.y) * 0.45;
    path += ` C${text(point(a.x, a.y - h))} ${text(point(b.x, b.y + h))} ${text(b)}`;
  }
  const oldEdge = { id: 'edge', source: 'a', target: 'b', paths: [path], arrows: [{ type: 'polygon', points: [tip, point(53.25, 31.5), point(46.75, 31.5)] }], labels: [] };
  geometry.edges.push(oldEdge);
  const queryBox = (box, tick) => geometry.nodes.filter(node => {
    tick(); return node.x <= box.x1 && node.x + node.width >= box.x0 && node.y <= box.y1 && node.y + node.height >= box.y0;
  });
  return { graph, geometry, logical, oldEdge, queryBox, start, sourceStub, targetStub, base };
}

test('taut routing preserves exact corridor anchors, nonzero row stubs, arrows and immutable inputs', () => {
  for (const triangle of [false, true]) {
    const f = fixture({ triangle }), original = JSON.stringify(f.geometry); freeze(f.graph); freeze(f.geometry);
    const router = createTautRouter(f.graph, f.geometry, normalizeOptions({ tautCornerRadius: 0 }), () => {}, f.queryBox);
    const replacement = router.tryEdge(f.logical, f.oldEdge);
    assert.ok(replacement, JSON.stringify(router.stats));
    assert.deepEqual(Object.keys(replacement), ['paths']);
    assert.ok(replacement.paths[0].startsWith('M50,154.999 C50,154.999 50,140 50,140'));
    assert.ok(replacement.paths[0].endsWith('C50,40 50,31.5 50,31.5'));
    assert.ok(router.stats.tautNecessaryCorners > 0); assert.equal(router.stats.tautRoundedCorners, 0);
    assert.equal(router.stats.tautAccepted, 1); assert.equal(JSON.stringify(f.geometry), original);
    const quality = evaluateCurveQuality({ ...f.geometry, edges: [{ ...f.oldEdge, ...replacement }] }, { tolerance: 0.01 });
    assert.equal(quality.incomplete, false); assert.equal(quality.curveNodeCollisionCount, 0); assert.equal(quality.arrowNodeCollisionCount, 0);
  }
});

test('optional whole-spline seed removes row-stub guides without changing the certified fallback', () => {
  const f = fixture(), before = JSON.stringify(f.geometry);
  freeze(f.graph); freeze(f.geometry);
  const options = normalizeOptions({});
  const oldRouter = createTautRouter(f.graph, f.geometry, options, () => {}, f.queryBox);
  const fallback = oldRouter.tryEdge(f.logical, f.oldEdge);
  const seededRouter = createTautRouter(f.graph, f.geometry, options, () => {}, f.queryBox);
  const seeded = seededRouter.tryEdge(f.logical, f.oldEdge, { includeSplineSeed: true });
  assert.ok(seeded);
  assert.deepEqual(seeded.paths, fallback.paths);
  assert.deepEqual(seeded.splineSeed.points[0], f.start);
  assert.deepEqual(seeded.splineSeed.points.at(-1), f.oldEdge.arrows[0].points[0]);
  assert.ok(!seeded.splineSeed.points.some(p => p.x === f.sourceStub.x && p.y === f.sourceStub.y));
  assert.ok(!seeded.splineSeed.points.some(p => p.x === f.targetStub.x && p.y === f.targetStub.y));
  seeded.splineSeed.points[0].x += 1;
  assert.equal(JSON.stringify(f.geometry), before);
  const limited = createTautRouter(f.graph, f.geometry,
    normalizeOptions({ maxTautRouteWork: oldRouter.stats.tautSearchWork }), () => {}, f.queryBox);
  assert.equal(limited.tryEdge(f.logical, f.oldEdge, { includeSplineSeed: true }), null);
  assert.equal(limited.stats.tautAccepted, 0, 'A truncated seed cannot publish an accepted route');
  assert.equal(limited.stats.tautRouteBudgetFallback, 1);
});

test('rounded corners require whole-hull portal and shape proofs; soft rejection retains a safe sharp path', () => {
  const f = fixture();
  const sharp = createTautRouter(f.graph, f.geometry, normalizeOptions({ tautCornerRadius: 0 }), () => {}, f.queryBox);
  const reference = sharp.tryEdge(f.logical, f.oldEdge); assert.ok(reference);
  const constrained = createTautRouter(f.graph, f.geometry, normalizeOptions({ tautCornerRadius: 8 }), () => {}, f.queryBox);
  const result = constrained.tryEdge(f.logical, f.oldEdge); assert.ok(result, JSON.stringify(constrained.stats));
  assert.ok(constrained.stats.tautRoundedCorners > 0);
  assert.equal(constrained.stats.tautAcceptedNecessaryCorners, constrained.stats.tautNecessaryCorners);
  assert.match(constrained.stats.tautPolicy, /inner row-slab corridor/);
  const roomy = createTautRouter(f.graph, f.geometry, normalizeOptions({ tautCornerRadius: 0.2, tautPortalInset: 2 }), () => {}, f.queryBox);
  const rounded = roomy.tryEdge(f.logical, f.oldEdge); assert.ok(rounded, JSON.stringify(roomy.stats));
  assert.ok(roomy.stats.tautRoundedCorners > 0);
  const quality = evaluateCurveQuality({ ...f.geometry, edges: [{ ...f.oldEdge, ...rounded }] }, { tolerance: 0.001 });
  assert.equal(quality.incomplete, false); assert.equal(quality.curveNodeCollisionCount, 0); assert.equal(quality.arrowNodeCollisionCount, 0);
  // Put an obstacle on a proved round, away from the two original sharp legs.
  // The next run must discard that round while keeping its certified sharp path.
  const numeric = text => text.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g).map(Number);
  const parts = result.paths[0].split('C'); let a = point(...numeric(parts[0])); let obstacle;
  for (const part of parts.slice(1)) {
    const v = numeric(part), c = point(v[0], v[1]), d = point(v[2], v[3]), b = point(v[4], v[5]);
    if (Math.abs((c.x - a.x) * (b.y - a.y) - (c.y - a.y) * (b.x - a.x)) > 1e-6) {
      obstacle = ellipse('corner-obstacle', (a.x + 3 * c.x + 3 * d.x + b.x) / 8,
        (a.y + 3 * c.y + 3 * d.y + b.y) / 8, 0.01); break;
    }
    a = b;
  }
  assert.ok(obstacle); f.geometry.nodes.push(obstacle);
  const obstructed = createTautRouter(f.graph, f.geometry, normalizeOptions({ tautCornerRadius: 8 }), () => {}, f.queryBox);
  const fallback = obstructed.tryEdge(f.logical, f.oldEdge); assert.ok(fallback, JSON.stringify(obstructed.stats));
  assert.ok(obstructed.stats.tautCornerCollisionFallback > 0);
  assert.equal(evaluateCurveQuality({ ...f.geometry, edges: [{ ...f.oldEdge, ...fallback }] }, { tolerance: 0.0001 }).curveNodeCollisionCount, 0);
});

test('source and target with no nonzero row stem retain their exact anchors without assuming a first vertical command', () => {
  const f = fixture({ triangle: true, noStems: true });
  const router = createTautRouter(f.graph, f.geometry, normalizeOptions({}), () => {}, f.queryBox);
  const replacement = router.tryEdge(f.logical, f.oldEdge); assert.ok(replacement, JSON.stringify(router.stats));
  assert.ok(replacement.paths[0].startsWith('M50,154.999 ')); assert.ok(replacement.paths[0].endsWith('50,31.5'));
  const quality = evaluateCurveQuality({ ...f.geometry, edges: [{ ...f.oldEdge, ...replacement }] }, { tolerance: 0.001 });
  assert.equal(quality.curveNodeCollisionCount, 0); assert.equal(quality.arrowNodeCollisionCount, 0);
});

test('zero-height rows and outside dummy lanes remain finite and valid', () => {
  const f = fixture({ zeroHeight: true });
  // Remove two neighbors consistently, yielding an unbounded outer lane.
  for (const index of [2, 4]) { f.graph.nodes[index].dummy = false; }
  // A separate channel with only its dummy avoids unlisted nodes in the graph.
  const keep = new Set(f.graph.nodes.map((_, i) => i).filter(i => ![2, 4].includes(i)));
  const mapping = new Map([...keep].map((old, i) => [old, i]));
  f.graph.nodes = f.graph.nodes.filter((_, i) => keep.has(i));
  f.graph.layers = f.graph.layers.map(layer => layer.filter(i => keep.has(i)).map(i => mapping.get(i)));
  f.logical.chain = f.logical.chain.map(i => mapping.get(i));
  const router = createTautRouter(f.graph, f.geometry, normalizeOptions({}), () => {}, f.queryBox);
  assert.ok(router.tryEdge(f.logical, f.oldEdge), JSON.stringify(router.stats));
});

test('blocked line, source/target, arrow and common-source ray proofs reject atomically', () => {
  const f = fixture();
  const options = normalizeOptions({ tautCornerRadius: 0 });
  const before = JSON.stringify(f.geometry);
  const hardBlock = ellipse('wall', 50, 140, 4);
  const blocked = createTautRouter(f.graph, f.geometry, options, () => {}, (box, tick) => [...f.queryBox(box, tick), hardBlock]);
  assert.equal(blocked.tryEdge(f.logical, f.oldEdge), null); assert.ok(blocked.stats.tautRejectedCollision > 0);
  const arrowBlock = ellipse('arrow-only', 52.5, 30.8, 0.3);
  const arrow = createTautRouter(f.graph, f.geometry, options, () => {}, (box, tick) => [...f.queryBox(box, tick), arrowBlock]);
  assert.equal(arrow.tryEdge(f.logical, f.oldEdge), null); assert.equal(arrow.stats.tautRejectedArrow, 1);
  const ray = createTautRouter(f.graph, f.geometry, options, () => {}, f.queryBox, { blocks(_source, _id, _start, _end, charge) { charge(); return true; } });
  assert.equal(ray.tryEdge(f.logical, f.oldEdge), null); assert.equal(ray.stats.tautRejectedSourceRay, 1);
  assert.equal(JSON.stringify(f.geometry), before);
});

test('route/search budgets fall back without masking hard global errors or modifying old geometry', () => {
  const f = fixture(), before = JSON.stringify(f.geometry);
  const local = createTautRouter(f.graph, f.geometry, normalizeOptions({ maxTautRouteWork: 1 }), () => {}, f.queryBox);
  assert.equal(local.tryEdge(f.logical, f.oldEdge), null); assert.equal(local.stats.tautRouteBudgetFallback, 1);
  const total = createTautRouter(f.graph, f.geometry, normalizeOptions({ maxTautWork: 0 }), () => {}, f.queryBox);
  assert.equal(total.tryEdge(f.logical, f.oldEdge), null); assert.equal(total.stats.tautSearchTruncated, true);
  assert.equal(total.stats.tautSearchTruncatedReason, 'maxTautWork'); assert.ok(total.stats.tautSearchWork > 0);
  assert.equal(total.tryEdge(f.logical, f.oldEdge), null); assert.equal(total.stats.tautSkippedSearchBudget, 1);
  const sentinel = new Error('original global route failure'); let running = false;
  const hard = createTautRouter(f.graph, f.geometry, normalizeOptions({ maxTautRouteWork: 0 }), () => { if (running) throw sentinel; }, f.queryBox);
  running = true; assert.throws(() => hard.tryEdge(f.logical, f.oldEdge), error => error === sentinel);
  assert.equal(JSON.stringify(f.geometry), before);
});

test('template mismatch and parallel edges preserve fallback; invalid graph/identity errors carry diagnostics', () => {
  const f = fixture(), options = normalizeOptions({});
  const router = createTautRouter(f.graph, f.geometry, options, () => {}, f.queryBox);
  const changed = { ...f.oldEdge, paths: ['M50,154.999 C50,154.999 50,31.5 50,31.5'] };
  assert.equal(router.tryEdge(f.logical, changed), null); assert.equal(router.stats.tautRejectedTemplate, 1);
  assert.throws(() => router.tryEdge(f.logical, { ...f.oldEdge, id: 'other' }), error => {
    assert.equal(error.code, 'AIG_FAST_TAUT_INPUT'); assert.equal(error.diagnostic.edgeId, 'edge'); assert.match(error.stack, /core_taut_routing/); return true;
  });
  f.graph.logicalEdges.push({ ...f.logical, original: { ...f.logical.original, id: 'parallel' } });
  const parallel = createTautRouter(f.graph, f.geometry, options, () => {}, f.queryBox);
  assert.equal(parallel.tryEdge(f.logical, f.oldEdge), null); assert.equal(parallel.stats.tautSkippedParallel, 1);
  const bad = structuredClone(f.graph); bad.layers[1].reverse();
  assert.throws(() => createTautRouter(bad, f.geometry, options, () => {}, f.queryBox), { code: 'AIG_FAST_TAUT_INPUT' });
});
