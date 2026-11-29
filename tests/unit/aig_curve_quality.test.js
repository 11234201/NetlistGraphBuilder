import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCurveQuality } from '../../tools/research/aig_fast_layout/quality.mjs';

const ellipse = (id, cx, cy, rx = 2, ry = rx) => ({ id, x: cx - rx, y: cy - ry, width: 2 * rx, height: 2 * ry,
  center: { x: cx, y: cy }, shapes: [{ type: 'ellipse', cx, cy, rx, ry }], labels: [] });
const polygon = (id, points) => {
  const xs = points.map(point => point.x), ys = points.map(point => point.y);
  const x = Math.min(...xs), y = Math.min(...ys), width = Math.max(...xs) - x, height = Math.max(...ys) - y;
  return { id, x, y, width, height, shapes: [{ type: 'polygon', points }], labels: [] };
};
const edge = (id, path, extra = {}) => ({ id, source: 'a', target: 'b', paths: [path], arrows: [], ...extra });
const graph = (edges, extraNodes = []) => ({ kind: 'curve-geometry.v1', bounds: { width: 300, height: 300 },
  nodes: [ellipse('a', -100, -100), ellipse('b', 100, 100), ...extraNodes], edges });

test('curve quality uses ellipse interiors rather than bounding boxes', () => {
  const obstacle = ellipse('obstacle', 0, 0, 10);
  const outside = evaluateCurveQuality(graph([edge('wire', 'M8 9 L9 8')], [obstacle]));
  assert.equal(outside.incomplete, false);
  assert.equal(outside.curveNodeCollisionCount, 0);
  const tangent = evaluateCurveQuality(graph([edge('wire', 'M-20 10 L20 10')], [obstacle]));
  assert.equal(tangent.curveNodeCollisionCount, 0);
  const inside = evaluateCurveQuality(graph([edge('wire', 'M-20 9 L20 9')], [obstacle]));
  assert.equal(inside.curveNodeCollisionCount, 1);
  assert.deepEqual(inside.examples.curveNodeCollisions, [{ edgeId: 'wire', nodeId: 'obstacle' }]);
});

test('polygon interior predicates reject triangle-box false positives and count traversals', () => {
  const triangle = polygon('triangle', [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 10 }]);
  assert.equal(evaluateCurveQuality(graph([edge('wire', 'M8 8 L9 9')], [triangle])).curveNodeCollisionCount, 0);
  assert.equal(evaluateCurveQuality(graph([edge('wire', 'M-1 2 L12 2')], [triangle])).curveNodeCollisionCount, 1);
  assert.equal(evaluateCurveQuality(graph([edge('wire', 'M0 0 L10 0')], [triangle])).curveNodeCollisionCount, 0);
});

test('incident edges can touch endpoints but cannot travel through their source or target', () => {
  const source = ellipse('a', 0, 0, 2), target = ellipse('b', 20, 0, 2);
  const make = path => ({ kind: 'curve-geometry.v1', nodes: [source, target], edges: [edge('wire', path)] });
  assert.equal(evaluateCurveQuality(make('M2 0 L18 0')).curveNodeCollisionCount, 0);
  assert.equal(evaluateCurveQuality(make('M-3 0 L18 0')).curveNodeCollisionCount, 1);
  assert.equal(evaluateCurveQuality(make('M-3 0 L23 0')).curveNodeCollisionCount, 2);
});

test('small bounded endpoint clipping is separate from unrelated or deep node penetration', () => {
  const make = path => ({ kind: 'curve-geometry.v1', nodes: [ellipse('a', 0, 0, 2), ellipse('b', 20, 0, 2)], edges: [edge('wire', path)] });
  const clip = evaluateCurveQuality(make('M1.99 0 L18 0'));
  assert.equal(clip.curveNodeCollisionCount, 0);
  assert.equal(clip.rawCurveNodeCollisionCount, 1);
  assert.equal(clip.endpointClipIntrusionCount, 1);
  assert.ok(clip.examples.endpointClipIntrusions[0].intrusionLength < 0.011);
  assert.ok(clip.examples.endpointClipIntrusions[0].depthUpperBound < 0.011);
  const target = evaluateCurveQuality(make('M2 0 L18.01 0'));
  assert.equal(target.endpointClipIntrusionCount, 1);
  assert.equal(target.examples.endpointClipIntrusions[0].endpoint, 'target');
  const unrelated = evaluateCurveQuality(graph([edge('wire', 'M1.99 0 L5 0')], [ellipse('obstacle', 0, 0, 2)]));
  assert.equal(unrelated.curveNodeCollisionCount, 1);
  assert.equal(unrelated.endpointClipIntrusionCount, 0);
  for (const path of ['M1.8 0 L18 0', 'M1.99 0 L-5 0', 'M1.99 0 L3 0 L-3 0', 'M3 0 L1.99 0 L3 0']) {
    const result = evaluateCurveQuality(make(path));
    assert.equal(result.curveNodeCollisionCount, 1, path);
    assert.equal(result.endpointClipIntrusionCount, 0, path);
  }
  assert.equal(evaluateCurveQuality(make('M1.99 0 L18 0'), { endpointClipMaxLength: 0.005 }).curveNodeCollisionCount, 1);
});

test('crossings count transverse events once, including internal vertices and shared-source edges', () => {
  const plain = evaluateCurveQuality(graph([edge('horizontal', 'M-10 0 L10 0'), edge('vertical', 'M0 -10 L0 10')]));
  assert.equal(plain.crossingCount, 1);
  const vertex = evaluateCurveQuality(graph([edge('horizontal', 'M-10 0 L0 0 L10 0'), edge('vertical', 'M0 -10 L0 10')]));
  assert.equal(vertex.crossingCount, 1);
  const sharedSource = evaluateCurveQuality(graph([edge('diagonal', 'M-10 -10 L10 10'), edge('other', 'M-10 -10 L-10 10 L10 -10')]));
  assert.equal(sharedSource.crossingCount, 1, 'Common logical source must not exclude a later crossing');
  const shuffled = evaluateCurveQuality(graph([edge('vertical', 'M0 -10 L0 10'), edge('horizontal', 'M-10 0 L0 0 L10 0')]));
  assert.equal(shuffled.crossingCount, vertex.crossingCount);
});

test('convergent endpoint touches, tangencies, overlaps and self-crossings remain distinct', () => {
  const converge = evaluateCurveQuality(graph([edge('left', 'M-10 0 L0 0'), edge('bottom', 'M0 -10 L0 0')]));
  assert.equal(converge.crossingCount, 0);
  assert.equal(converge.nonCrossingTouchCount, 1);
  const tangent = evaluateCurveQuality(graph([edge('horizontal', 'M-10 0 L10 0'), edge('vee', 'M-10 10 L0 0 L10 10')]));
  assert.equal(tangent.crossingCount, 0);
  const overlap = evaluateCurveQuality(graph([edge('one', 'M-10 0 L10 0'), edge('two', 'M0 0 L5 0 L15 0')]));
  assert.equal(overlap.crossingCount, 0);
  assert.equal(overlap.overlapAmbiguityCount, 1, 'Count the overlapping edge pair, not subdivision pairs');
  const self = evaluateCurveQuality(graph([edge('self', 'M-10 -10 L10 10 L-10 10 L10 -10')]));
  assert.equal(self.crossingCount, 0);
  assert.equal(self.selfCrossingCount, 1);
});

test('adaptive cubic flattening detects a bowed curve obstacle and records precision', () => {
  const geometry = graph([edge('curve', 'M0 0 C0 10 10 10 10 0')], [ellipse('obstacle', 5, 7.5, 0.4)]);
  const original = JSON.stringify(geometry);
  const result = evaluateCurveQuality(geometry, { tolerance: 0.01 });
  assert.equal(result.incomplete, false);
  assert.equal(result.curveNodeCollisionCount, 1);
  assert.equal(result.precision.approximateCurves, true);
  assert.ok(result.segments > 2);
  assert.ok(result.totalCurveLength > 19 && result.totalCurveLength <= 20.01);
  assert.ok(result.curveLengthErrorUpperBound > 0);
  assert.equal(JSON.stringify(geometry), original);
  assert.equal(evaluateCurveQuality(graph([edge('relative', 'm0 0 c0 10 10 10 10 0')]), { tolerance: 0.01 }).totalCurveLength, result.totalCurveLength);
});

test('arrow-node collisions are measured separately and allow boundary-only contact', () => {
  const target = ellipse('target', 10, 0, 2);
  const arrow = tip => ({ type: 'polygon', points: [{ x: tip, y: 0 }, { x: 5, y: -1 }, { x: 5, y: 1 }] });
  const okay = evaluateCurveQuality(graph([edge('wire', 'M0 0 L5 0', { arrows: [arrow(8)] })], [target]));
  assert.equal(okay.arrowNodeCollisionCount, 0);
  const bad = evaluateCurveQuality(graph([edge('wire', 'M0 0 L5 0', { arrows: [arrow(9)] })], [target]));
  assert.equal(bad.curveNodeCollisionCount, 0);
  assert.equal(bad.arrowNodeCollisionCount, 1);
  assert.deepEqual(bad.examples.arrowNodeCollisions, [{ edgeId: 'wire', nodeId: 'target' }]);
});

test('budget exhaustion is explicit and does not report incomplete counts as zero', () => {
  const curve = graph([edge('curve', 'M0 0 C0 100 100 100 100 0')]);
  for (const options of [{ maxFlattenDepth: 1, tolerance: 0.001 }, { maxSegments: 1 }, { maxIndexCells: 1 }, { maxPathCharacters: 1 }]) {
    const result = evaluateCurveQuality(curve, options);
    assert.equal(result.incomplete, true);
    assert.equal(result.curveNodeCollisionCount, null);
    assert.equal(result.crossingCount, null);
    assert.ok(result.incompleteReasons.length > 0);
    assert.equal(typeof result.observed.crossingCount, 'number');
  }
  const crowded = graph(Array.from({ length: 10 }, (_, index) => edge(`wire${index}`, `M-10 ${index} L10 ${index}`)));
  assert.equal(evaluateCurveQuality(crowded, { maxCandidateChecks: 1 }).incomplete, true);
});

test('malformed curves and non-finite geometry fail instead of producing metrics', () => {
  for (const path of ['M0 0 C1 2 3 4', 'M0 0 H5', 'M0 0 LInfinity 2', 'M0 0 Z', 'L0 0 L1 1', '', 'M0 0', 'M0 0 L0 0', 'M0 0 C0 0 0 0 0 0']) {
    assert.throws(() => evaluateCurveQuality(graph([edge('bad', path)])), { code: 'AIG_CURVE_QUALITY_INVALID_GEOMETRY' });
  }
  const invalid = graph([edge('wire', 'M0 0 L1 1')]); invalid.nodes[0].width = NaN;
  assert.throws(() => evaluateCurveQuality(invalid), { code: 'AIG_CURVE_QUALITY_INVALID_GEOMETRY' });
  const duplicate = graph([edge('same', 'M0 0 L1 1'), edge('same', 'M0 1 L1 0')]);
  assert.throws(() => evaluateCurveQuality(duplicate), /duplicate edge ID/);
  assert.throws(() => evaluateCurveQuality(graph([]), { tolerance: 0 }), /Invalid curve quality option/);
});

test('spatial index avoids scanning all separated curve pairs and examples are bounded', () => {
  const edges = Array.from({ length: 100 }, (_, index) => edge(`wire${index}`, `M${index * 200} 0 L${index * 200 + 20} 0`));
  const result = evaluateCurveQuality(graph(edges));
  assert.equal(result.incomplete, false);
  assert.equal(result.crossingCount, 0);
  assert.ok(result.work.candidateChecks < 1000, 'Separated segments must not cause an all-pairs scan');
  const many = evaluateCurveQuality(graph(Array.from({ length: 10 }, (_, i) => edge(`wire${i}`, `M-20 ${i / 10} L20 ${i / 10}`)), [ellipse('obstacle', 0, 0, 5)]), { maxExamples: 2 });
  assert.equal(many.curveNodeCollisionCount, 10);
  assert.equal(many.examples.curveNodeCollisions.length, 2);
});
