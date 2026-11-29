import test from 'node:test';
import assert from 'node:assert/strict';
import { createDotSplineFitter, DOT_SPLINE_DEFAULTS } from '../../tools/research/aig_fast_layout/core_dot_spline.mjs';

const p = (x, y) => ({ x, y });
const free = { x: 0, y: 0 };
const request = (points, extra = {}) => ({ points, acceptCubic: () => true, acceptPath: () => true, ...extra });
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const near = (actual, expected, tolerance = 1e-10) => assert.ok(Math.abs(actual - expected) <= tolerance,
  `${actual} differs from ${expected}`);
const controls = cubics => [cubics[0].start, ...cubics.flatMap(c => [c.first, c.second, c.end])];

// Golden NUMBERS were obtained by a tiny C probe linked to the pre-existing
// native Graphviz 16.1.0 libpathplan.a, source commit e41c710710be080ad37af1b51c6e2f8beffa9ee5.
// Proutespline(NULL,0,input,tangents,&output) has no obstacle rejections, so these
// isolate the actual source fit/split math from our stricter certificates.
// Probes and raw JSONL remain in remote E2 dc_runs/dot_spline_source_probe_v{1,2}.*.
test('dot spline matches pinned native pathplan controls for free, constrained, multi-bend and straight input', () => {
  const cases = [
    { points: [p(0, 100), p(50, 50), p(0, 0)], startTangent: free, endTangent: free,
      expected: [[0, 100], [0, 100], [50, 81.426968052735447], [50, 50], [50, 18.573031947264553], [0, 0], [0, 0]] },
    { points: [p(0, 100), p(20, 10), p(40, 5), p(60, 0)], startTangent: p(0, -1), endTangent: p(0, -1),
      expected: [[0, 100], [0, 48.169316490264002], [60, 51.830683509735998], [60, 0]] },
    { points: [p(0, 100), p(40, 80), p(60, 40), p(10, 0)], startTangent: free, endTangent: free,
      expected: [[0, 100], [0, 100], [68.090185681134543, 76.834374134318978], [60, 40], [53.895021068190175, 12.204212990957885], [10, 0], [10, 0]] },
    { points: [p(0, 100), p(50, 50), p(100, 0)], startTangent: p(1, -1), endTangent: p(1, -1),
      expected: [[0, 100], [44.444444444444436, 55.555555555555564], [55.555555555555564, 44.444444444444436], [100, 0]] },
    // Non-singular positive coefficients, so mkspline's chord/3 fallback does
    // not mask a sign/matrix error. This free-space math oracle is deliberately
    // not a monotone routing acceptance fixture: the portal gate would reject it.
    { points: [p(0, 100), p(50, 100), p(100, 0)], startTangent: p(1, 0), endTangent: p(0, 1),
      expected: [[0, 100], [82.098382022220349, 100], [100, -153.20949313333151], [100, 0]] }
  ];
  for (const value of cases) {
    const fitter = createDotSplineFitter(), result = fitter.fit(request(value.points, value));
    assert.ok(result, JSON.stringify(fitter.stats));
    const output = controls(result.cubics); assert.equal(output.length, value.expected.length);
    for (let i = 0; i < output.length; i++) { near(output[i].x, value.expected[i][0]); near(output[i].y, value.expected[i][1]); }
    assert.equal(result.sourceCommit, 'e41c710710be080ad37af1b51c6e2f8beffa9ee5');
    assert.equal(fitter.stats.dotSplineAccepted, 1);
  }
});

test('free endpoint split uses one shared forward tangent and does not add row-center corners', () => {
  const points = freeze([p(0, 100), p(40, 80), p(60, 40), p(10, 0)]), original = JSON.stringify(points);
  const fitter = createDotSplineFitter(), result = fitter.fit(request(points));
  assert.ok(result); assert.equal(result.cubics.length, 2); assert.equal(result.splits, 1);
  const [a, b] = result.cubics;
  assert.deepEqual(a.end, p(60, 40)); // The largest-error support, not the first input bend.
  assert.deepEqual(a.end, b.start);
  const tangentA = p(a.end.x - a.second.x, a.end.y - a.second.y);
  const tangentB = p(b.first.x - b.start.x, b.first.y - b.start.y);
  near(tangentA.x * tangentB.y - tangentA.y * tangentB.x, 0);
  assert.ok(tangentA.x * tangentB.x + tangentA.y * tangentB.y > 0);
  assert.deepEqual(a.start, a.first); assert.deepEqual(b.second, b.end); // Free, not forced-vertical.
  assert.equal(JSON.stringify(points), original);
  assert.ok(Object.isFrozen(result.cubics) && Object.isFrozen(a) && Object.isFrozen(a.first));
  assert.ok(fitter.stats.dotSplineShortcutRejects > 0);
});

test('segment certificates see source handle trials and whole-path certificate is still mandatory', () => {
  const seen = []; let pathChecks = 0;
  const fitter = createDotSplineFitter();
  const result = fitter.fit(request([p(0, 100), p(100, 0)], {
    startTangent: p(1, 0), endTangent: p(1, 0),
    acceptCubic(cubic, charge) { charge(3); seen.push(cubic); return cubic.first.x < 40; },
    acceptPath(cubics, charge) { charge(5); pathChecks++; assert.equal(cubics.length, 1); return true; }
  }));
  assert.ok(result); assert.equal(seen.length, 2); assert.equal(pathChecks, 1);
  near(seen[0].first.x, 2 * seen[1].first.x); // a=4 then a=2.
  assert.equal(fitter.stats.dotSplineCubicRejects, 1);
  const rejected = createDotSplineFitter();
  assert.equal(rejected.fit(request([p(0, 100), p(100, 0)], { acceptPath: () => false })), null);
  assert.equal(rejected.stats.dotSplinePathRejects, 1); assert.equal(rejected.stats.dotSplineAccepted, 0);
});

test('an unproved terminal chord is never forced and partial successful recursion never escapes', () => {
  const terminal = createDotSplineFitter(); let checked = 0;
  assert.equal(terminal.fit(request([p(0, 100), p(100, 0)], { acceptCubic: () => { checked++; return false; },
    acceptPath: () => assert.fail('No complete path exists') })), null);
  assert.equal(checked, 11); assert.equal(terminal.stats.dotSplineTerminalRejects, 1);
  const partial = createDotSplineFitter(); let leftAccepted = false;
  const result = partial.fit(request([p(0, 100), p(50, 50), p(0, 0)], {
    acceptCubic(c) { if (c.start.y === 100) { leftAccepted = true; return true; } return false; },
    acceptPath: () => assert.fail('A rejected half must not reach the final certificate')
  }));
  assert.equal(result, null); assert.equal(leftAccepted, true); assert.equal(partial.stats.dotSplineAcceptedCubics, 0);
});

test('input, split-depth and output-segment limits return explicit bounded soft failures', () => {
  const points = [p(0, 100), p(50, 50), p(0, 0)];
  for (const [option, value, stat] of [['dotSplineMaxInputPoints', 2, 'dotSplineInputLimitFallback'],
    ['dotSplineMaxDepth', 0, 'dotSplineDepthLimitFallback'], ['dotSplineMaxSegments', 1, 'dotSplineSegmentLimitFallback']]) {
    const fitter = createDotSplineFitter({ [option]: value });
    assert.equal(fitter.fit(request(points, { edgeId: 'ordinary-edge' })), null);
    assert.equal(fitter.stats[stat], 1); assert.equal(fitter.stats.dotSplineAccepted, 0);
    assert.deepEqual(fitter.stats.dotSplineFallbackExamples, [{ edgeId: 'ordinary-edge', reason: stat }]);
  }
  const degenerate = createDotSplineFitter();
  assert.equal(degenerate.fit(request([p(1, 2), p(1, 2)])), null);
  assert.equal(degenerate.stats.dotSplineDegenerateFallback, 1);
  const duplicates = createDotSplineFitter(), result = duplicates.fit(request([p(0, 100), p(0, 100), p(20, 0)]));
  assert.ok(result); assert.equal(duplicates.stats.dotSplineDuplicatePoints, 1);
  const overflow = createDotSplineFitter();
  assert.equal(overflow.fit(request([p(-Number.MAX_VALUE, 0), p(Number.MAX_VALUE, 0)])), null);
  assert.equal(overflow.stats.dotSplineNumericFallback, 1);
  assert.equal(overflow.fit(request([p(0, 100), p(20, 0)], {
    startTangent: p(Number.MAX_VALUE, Number.MAX_VALUE) })), null);
  assert.equal(overflow.stats.dotSplineNumericFallback, 2); // Never silently turn an overflowing direction into a free endpoint.
});

test('all certificate work is charged, route and shared quotas differ, original hard errors retain identity and cause', () => {
  const points = [p(0, 100), p(20, 0)], original = JSON.stringify(points);
  const local = createDotSplineFitter({ maxDotSplineRouteWork: 20 });
  assert.equal(local.fit(request(points, { acceptCubic(_c, charge) { charge(30); return true; } })), null);
  assert.equal(local.stats.dotSplineRouteBudgetFallback, 1); assert.equal(local.stats.dotSplineSearchTruncated, false);
  assert.ok(local.fit(request(points))); // Route budget starts afresh, sharing only the global quota.
  const shared = createDotSplineFitter({ maxDotSplineWork: 0 });
  assert.equal(shared.fit(request(points)), null); assert.equal(shared.stats.dotSplineSearchTruncated, true);
  assert.equal(shared.stats.dotSplineSearchTruncatedReason, 'maxDotSplineWork');
  assert.equal(shared.fit(request(points)), null); assert.equal(shared.stats.dotSplineSkippedSearchBudget, 1);
  const sentinel = new Error('original operation failure', { cause: new Error('original cause') });
  for (const owner of ['tick', 'segment', 'path']) {
    const fitter = createDotSplineFitter({}, () => { if (owner === 'tick') throw sentinel; });
    assert.throws(() => fitter.fit(request(points, {
      acceptCubic: () => { if (owner === 'segment') throw sentinel; return true; },
      acceptPath: () => { if (owner === 'path') throw sentinel; return true; }
    })), error => error === sentinel && error.cause.message === 'original cause');
  }
  assert.equal(JSON.stringify(points), original);
});

test('certificate API rejects async or absent answers and invalid input carries owning diagnostic fields', () => {
  const points = [p(0, 100), p(20, 0)];
  for (const broken of [{ points }, request([p(NaN, 0), p(1, 2)]),
    request(points, { startTangent: p(Infinity, 0) }), request(points, { acceptCubic: () => undefined }),
    request(points, { acceptPath: () => Promise.resolve(true) })]) {
    assert.throws(() => createDotSplineFitter().fit(broken), error =>
      error.code === 'AIG_FAST_DOT_SPLINE_INPUT' && error.diagnostic.code === error.code &&
      error.stack.includes('core_dot_spline.mjs'));
  }
  for (const key of Object.keys(DOT_SPLINE_DEFAULTS)) {
    assert.throws(() => createDotSplineFitter({ [key]: -1 }), { code: 'AIG_FAST_DOT_SPLINE_INPUT' });
  }
});

test('completed spline construction is deterministic and translation covariant without reference geometry', () => {
  const points = [p(0, 100), p(40, 80), p(60, 40), p(10, 0)];
  const baseline = createDotSplineFitter().fit(request(points));
  for (let attempt = 0; attempt < 4; attempt++) assert.deepEqual(createDotSplineFitter().fit(request(structuredClone(points))), baseline);
  const offset = p(1500, -750), moved = points.map(q => p(q.x + offset.x, q.y + offset.y));
  const output = createDotSplineFitter().fit(request(moved));
  const before = controls(baseline.cubics), after = controls(output.cubics); assert.equal(after.length, before.length);
  for (let i = 0; i < before.length; i++) { near(after[i].x - offset.x, before[i].x); near(after[i].y - offset.y, before[i].y); }
});
