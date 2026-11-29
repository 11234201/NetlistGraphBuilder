import test from 'node:test';
import assert from 'node:assert/strict';
import { routeVisible } from '../../tools/research/aig_fast_layout/core_visibility.mjs';
import { normalizeOptions } from '../../tools/research/aig_fast_layout/core_graph.mjs';
import { createSourceRayIndex } from '../../tools/research/aig_fast_layout/core_source_rays.mjs';
import { evaluateCurveQuality } from '../../tools/research/aig_fast_layout/quality.mjs';

const p = (x, y) => ({ x, y });
const options = extra => normalizeOptions({ routingPolicy: 'dot-corridor',
  dotCorridorEndpointPolicy: 'dot-box', portalPolicy: 'rank-plane',
  maxDotSplineWork: 0, maxTautWork: 0, ...extra });
const circle = (id, x, y) => ({ id, center: p(x, y), x: x - 10, y: y - 10,
  width: 20, height: 20, labels: [], shapes: [{ type: 'ellipse', cx: x, cy: y, rx: 10, ry: 10 }] });
const freeze = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
};

function fixture({ keepStem = false, collinear = false } = {}) {
  const nodes = [circle('source', 100, 200), circle('near', 100, 100), circle('right', 220, 100)];
  const proper = nodes.map((n, index) => ({ id: n.id, index, rank: index ? 1 : 0,
    ...n.center, width: n.width, height: n.height, dummy: false }));
  const logicalEdges = [1, 2].map(target => ({ original: { id: `to-${proper[target].id}`,
    source: 'source', target: proper[target].id, slot: 0 }, source: 0, target, chain: [0, target] }));
  const edge = (id, target, x, targetX, targetY = 100) => ({ id, source: 'source', target,
    paths: [`M${x},189.999 C${x},186 ${x},183 ${x},180 C${x},150 ${targetX},145 ${targetX},${targetY + 16.5}`],
    arrows: [{ type: 'polygon', points: [p(targetX, targetY + 10), p(targetX + 3.25, targetY + 16.5), p(targetX - 3.25, targetY + 16.5)] }], labels: [] });
  // The diagonal edge initially reserves a vertical stem through the source
  // center. The near edge's offset attachment does not reserve that same ray.
  const edges = [edge('to-near', 'near', 97, 100), edge('to-right', 'right', 100, 220)];
  const layers = [[0], [1, 2]], rowHeights = [20, 20];
  if (keepStem) {
    // Parallel logical edges retain the original certified stems and cannot
    // release them through this unique-edge routing experiment.
    logicalEdges.push({ ...logicalEdges[1], original: { ...logicalEdges[1].original, id: 'right-parallel', slot: 1 } });
    edges.push({ ...structuredClone(edges[1]), id: 'right-parallel' });
  }
  if (collinear) {
    const far = circle('far', 100, 20); nodes.push(far);
    proper.push({ id: 'far', index: 3, rank: 2, ...far.center, width: 20, height: 20, dummy: false },
      { id: '@far', index: 4, rank: 1, x: 145, y: 100, width: 2, height: 0, dummy: true });
    logicalEdges.push({ original: { id: 'to-far', source: 'source', target: 'far', slot: 0 }, source: 0, target: 3, chain: [0, 4, 3] });
    edges.push(edge('to-far', 'far', 103, 100, 20));
    edges.at(-1).paths = ['M103,189.999 C103,186 103,183 103,180 C103,165 145,145 145,130 C145,110 145,90 145,70 C145,50 100,50 100,36.5'];
    layers[1] = [1, 4, 2]; layers.push([3]); rowHeights.push(20);
  }
  return { graph: { nodes: proper, layers, rowHeights, logicalEdges },
    geometry: { kind: 'curve-geometry.v1', bounds: { width: 280, height: 230 }, nodes, edges } };
}

function permuted(input) {
  const f = structuredClone(input), count = f.graph.nodes.length, remap = index => count - 1 - index;
  f.graph.nodes.reverse();
  f.graph.nodes.forEach((node, index) => { node.index = index; });
  f.graph.layers = f.graph.layers.map(layer => layer.map(remap));
  f.graph.logicalEdges.reverse(); f.geometry.edges.reverse(); f.geometry.nodes.reverse();
  for (const logical of f.graph.logicalEdges) {
    logical.source = remap(logical.source); logical.target = remap(logical.target); logical.chain = logical.chain.map(remap);
  }
  return f;
}
const canonicalEdges = geometry => [...geometry.edges].sort((a, b) => a.id.localeCompare(b.id));
const cubicCount = geometry => geometry.edges.reduce((sum, edge) => sum + edge.paths.reduce((n, path) => n + (path.match(/C/g) || []).length, 0), 0);

test('one frozen first-pass stem index recovers a vertical direct edge after its sibling becomes diagonal', () => {
  const f = fixture(), before = structuredClone(f.geometry), graphBefore = JSON.stringify(f.graph);
  assert.equal(createSourceRayIndex(before, () => {}).blocks('source', 'to-near', p(100, 189.999), p(100, 116.5)), true);
  freeze(f.graph); freeze(f.geometry.nodes);
  const stats = routeVisible(f.geometry, f.graph, options(), () => {});
  assert.equal(stats.visibilitySourceRayRecheckIndexBuilds, 1);
  assert.equal(stats.visibilitySourceRayRecheckAttempts, 1); assert.equal(stats.visibilitySourceRayRecheckRecovered, 1);
  assert.equal(stats.visibilityAttempts, 2); assert.equal(stats.visibilityRejectedSourceRay, 1);
  assert.equal(stats.visibilityAccepted, 2); assert.equal(stats.dotCorridorOriginalFallback, 0);
  assert.equal(stats.visibleTautFallbackAttempts, 1); assert.equal(stats.visibleTautFallbackAccepted, 0);
  assert.equal(stats.dotSplineAttempts, 1, 'the recheck must not run the fallback spline a second time');
  assert.equal(stats.visibilityCubicSegmentsSaved, cubicCount(before) - cubicCount(f.geometry));
  assert.match(f.geometry.edges[0].paths[0], /^M100,189\.999 C100,189\.999 100,116\.5 100,116\.5$/);
  assert.notDeepEqual(f.geometry.edges[1].paths, before.edges[1].paths);
  assert.equal(JSON.stringify(f.graph), graphBefore); assert.deepEqual(f.geometry.nodes, before.nodes);
  const quality = evaluateCurveQuality(f.geometry, { tolerance: .001 });
  assert.equal(quality.incomplete, false); assert.equal(quality.curveNodeCollisionCount, 0); assert.equal(quality.arrowNodeCollisionCount, 0);
});

test('a stem retained in first-pass geometry remains reserved for every recheck', () => {
  const f = fixture({ keepStem: true }), before = structuredClone(f.geometry);
  const stats = routeVisible(f.geometry, f.graph, options(), () => {});
  assert.equal(stats.visibilitySourceRayRecheckIndexBuilds, 1); assert.equal(stats.visibilitySourceRayRecheckAttempts, 1);
  assert.equal(stats.visibilitySourceRayRecheckRecovered, 0); assert.equal(stats.dotCorridorOriginalFallback, 1);
  assert.equal(stats.visibilityAccepted, 0); assert.equal(stats.visibilitySkippedParallel, 2);
  assert.equal(stats.visibleTautFallbackAttempts, 1); assert.deepEqual(f.geometry, before);
});

test('two same-source collinear rechecks cannot accept overlapping direct paths past a nearer node', () => {
  const f = fixture({ collinear: true }), before = structuredClone(f.geometry);
  const stats = routeVisible(f.geometry, f.graph, options(), () => {});
  assert.equal(stats.visibilitySourceRayRecheckIndexBuilds, 1); assert.equal(stats.visibilitySourceRayRecheckAttempts, 2);
  assert.equal(stats.visibilitySourceRayRecheckRecovered, 1); assert.equal(stats.dotCorridorOriginalFallback, 1);
  assert.notDeepEqual(f.geometry.edges[0].paths, before.edges[0].paths);
  assert.deepEqual(f.geometry.edges[2].paths, before.edges[2].paths, 'the farther edge must retain its separate old path');
  assert.equal(stats.visibleTautFallbackAttempts, 2, 'rechecks do not enqueue another fallback pass');
});

test('frozen rechecks are invariant under node and edge input permutations', () => {
  for (const variant of [{}, { keepStem: true }, { collinear: true }]) {
    const f = fixture(variant), other = permuted(f);
    const first = routeVisible(f.geometry, f.graph, options(), () => {});
    const second = routeVisible(other.geometry, other.graph, options(), () => {});
    assert.deepEqual(canonicalEdges(other.geometry), canonicalEdges(f.geometry));
    for (const key of ['visibilitySourceRayRecheckAttempts', 'visibilitySourceRayRecheckRecovered',
      'visibilitySourceRayRecheckIndexBuilds', 'visibilityAccepted', 'dotCorridorOriginalFallback']) assert.equal(second[key], first[key], key);
  }
});

test('older endpoint and routing policies do not build a recheck index or change original fallback accounting', () => {
  for (const extra of [{ dotCorridorEndpointPolicy: 'center-clip' }, { routingPolicy: 'visible-all' }]) {
    const f = fixture(), original = structuredClone(f.geometry.edges[0]);
    const stats = routeVisible(f.geometry, f.graph, options(extra), () => {});
    assert.equal(stats.visibilitySourceRayRecheckAttempts, undefined); assert.equal(stats.visibilitySourceRayRecheckIndexBuilds, undefined);
    assert.deepEqual(f.geometry.edges[0], original);
    if (extra.dotCorridorEndpointPolicy) assert.equal(stats.dotCorridorOriginalFallback, 1);
  }
});

test('recheck index and direct-certificate failures propagate original exceptions and leave the failed edge intact', () => {
  for (const boundary of ['createSourceRayIndex', 'attemptDirect']) {
    const f = fixture(), before = structuredClone(f.geometry), cause = new Error('nested routing context');
    const error = new Error(`recheck ${boundary} work budget`, { cause });
    error.code = 'AIG_FAST_WORK_BUDGET'; error.diagnostic = { code: error.code, phase: 'routing', edgeId: 'to-near' };
    assert.throws(() => routeVisible(f.geometry, f.graph, options(), () => {
      if (f.geometry.edges[1].paths[0] !== before.edges[1].paths[0] && new Error().stack.includes(boundary)) throw error;
    }), actual => actual === error && actual.cause === cause && actual.diagnostic.edgeId === 'to-near');
    assert.deepEqual(f.geometry.edges[0], before.edges[0]);
    assert.notDeepEqual(f.geometry.edges[1], before.edges[1], 'the completed first-pass edge remains committed');
  }
});
