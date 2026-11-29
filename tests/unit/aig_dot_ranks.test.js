import test from 'node:test';
import assert from 'node:assert/strict';
import { solveDotRanks, balanceDotRanks } from '../../tools/research/aig_fast_layout/core_dot_ranks.mjs';
import { prepareGraph, normalizeOptions } from '../../tools/research/aig_fast_layout/core_graph.mjs';

function graph(count, pairs) {
  const nodes = Array.from({ length: count }, (_, index) => ({ id: String.fromCharCode(97 + index), index, rank: 0, dummy: false }));
  for (let source = 0; source < count; source++) for (const [a, b] of pairs) if (a === source) nodes[b].rank = Math.max(nodes[b].rank, nodes[a].rank + 1);
  const logicalEdges = pairs.map(([source, target], index) => ({ source, target,
    original: { id: `e${index}`, source: nodes[source].id, target: nodes[target].id } }));
  return { nodes, logicalEdges };
}
const options = () => normalizeOptions({ viewStyle: 'abc', logicRankPolicy: 'dot-ns' });
const span = (coordinates, edges) => {
  const rank = new Map(coordinates.map(v => [v.id, v.x]));
  let result = 0;
  for (const e of edges) { const length = rank.get(e.original.target) - rank.get(e.original.source); assert.ok(length >= 1); result += length; }
  return result;
};

function exhaustive(count, pairs) {
  const ranks = new Int32Array(count); let minimum = Infinity;
  function visit(index) {
    if (index === count) {
      if (Math.min(...ranks) !== 0) return;
      let total = 0;
      for (const [a, b] of pairs) { if (ranks[b] <= ranks[a]) return; total += ranks[b] - ranks[a]; }
      minimum = Math.min(minimum, total); return;
    }
    for (let value = 0; value < count; value++) { ranks[index] = value; visit(index + 1); }
  }
  visit(0); return minimum;
}

test('real DAG rank simplex matches independent exhaustive minimum edge spans on small graphs', () => {
  const cases = [
    [[0, 2], [1, 3], [2, 3], [3, 4], [0, 4]],
    [[0, 2], [1, 2], [2, 3], [1, 4], [3, 4]],
    [[0, 1], [1, 3], [2, 3], [3, 4]],
    [[0, 3], [1, 2], [2, 3], [0, 4], [3, 4]],
    [[0, 2], [0, 3], [1, 2], [2, 4], [3, 4]],
    [[0, 4], [1, 2], [2, 3], [3, 4]],
  ];
  for (const pairs of cases) {
    const g = graph(5, pairs), original = structuredClone(g);
    const result = solveDotRanks(g.nodes, g.logicalEdges, options());
    assert.equal(result.stats.rankNsOptimal, true);
    assert.equal(span(result.coordinates, g.logicalEdges), exhaustive(5, pairs));
    assert.equal(result.stats.rankNsObjective, span(result.coordinates, g.logicalEdges));
    assert.deepEqual(g, original);
  }
});

test('TB balancing preserves objective and chooses least populated feasible ranks, including smallest-rank ties', () => {
  const problem = { nodes: ['a', 'b', 'c', 'd'].map(id => ({ id })),
    edges: [['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd']].map(([source, target], i) => ({ id: String(i), source, target, minLen: 1, weight: 1 })),
    coordinates: [{ id: 'a', x: 0 }, { id: 'b', x: 1 }, { id: 'c', x: 1 }, { id: 'd', x: 4 }] };
  const original = structuredClone(problem), result = balanceDotRanks(problem);
  const ranks = new Map(result.coordinates.map(v => [v.id, v.x]));
  assert.equal(result.objective, 8);
  assert.deepEqual([ranks.get('b'), ranks.get('c')].sort(), [2, 3]);
  assert.equal(result.moves, 2);
  assert.deepEqual(balanceDotRanks({ nodes: [...problem.nodes].reverse(), edges: [...problem.edges].reverse(),
    coordinates: [...problem.coordinates].reverse() }), result);
  assert.deepEqual(problem, original);
});

test('rank soft quota returns a complete feasible snapshot and hard caller errors propagate unchanged', () => {
  const g = graph(5, [[0, 2], [1, 3], [2, 3], [3, 4], [0, 4]]), original = structuredClone(g);
  const result = solveDotRanks(g.nodes, g.logicalEdges, { ...options(), maxDotRankSearchWork: 0 });
  assert.equal(result.coordinates.length, 5);
  assert.equal(result.stats.rankNsTruncated, true);
  assert.equal(result.stats.rankNsTruncationReason, 'maxSearchWork');
  assert.equal(span(result.coordinates, g.logicalEdges), result.stats.rankNsObjective);
  const error = new Error('rank owner failed', { cause: new Error('original cause') }); let work = 0;
  assert.throws(() => solveDotRanks(g.nodes, g.logicalEdges, options(), amount => {
    work += amount ?? 1; if (work > 40) throw error;
  }), value => value === error);
  assert.deepEqual(g, original);
});

test('rank solver uses topology only, retains parallel-slot multiplicity and rejects incomplete snapshots', () => {
  const g = graph(4, [[0, 2], [0, 2], [1, 2], [2, 3]]);
  for (const node of g.nodes) for (const name of ['x', 'y', 'shapes', 'labels']) Object.defineProperty(node, name, { get() { throw new Error(`oracle ${name} read`); } });
  const result = solveDotRanks(g.nodes, g.logicalEdges, options());
  assert.equal(result.stats.rankNsObjective, span(result.coordinates, g.logicalEdges));
  assert.throws(() => balanceDotRanks({ nodes: [{ id: 'a' }], edges: [], coordinates: [] }), /cover every node/);
  assert.throws(() => balanceDotRanks({ nodes: [{ id: 'a' }], edges: [], coordinates: [{ id: 'a', x: 100001 }] }), /Invalid TB rank/);
});

test('rank phase keeps Standard fixed levels and is invariant to raw measured-array order', () => {
  const g = graph(5, [[0, 2], [1, 3], [2, 3], [3, 4], [0, 4]]);
  const input = { nodes: g.nodes.map(n => ({ id: n.id, level: n.rank,
    kind: n.index < 2 ? 'pi' : n.index === 4 ? 'po' : 'and', width: 20, height: 20,
    shapes: [{ type: 'ellipse', cx: 0, cy: 0, rx: 10, ry: 10 }], labels: [] })),
  edges: g.logicalEdges.map(e => ({ ...e.original, slot: e.source, inverted: false })) };
  const result = prepareGraph(input, options(), () => {});
  const reversed = prepareGraph({ nodes: [...input.nodes].reverse(), edges: [...input.edges].reverse() }, options(), () => {});
  assert.deepEqual(result, reversed);
  assert.ok(result.stats.rankNsObjective < result.stats.earliestTotalSpan);
  const originalStandard = prepareGraph(input, normalizeOptions({ viewStyle: 'standard', logicRankPolicy: 'latest-feasible' }), () => {});
  const standard = prepareGraph(input, normalizeOptions({ viewStyle: 'standard', logicRankPolicy: 'dot-ns' }), () => {});
  assert.deepEqual(standard, originalStandard);
});

test('attaining every edge minLen certifies the optimum without simplex search or pivots', () => {
  const g = graph(7, [[0, 1], [0, 2], [1, 3], [2, 3], [4, 5]]);
  // Distinct component translations and an isolated node must still normalize
  // through TB balance after the edge-wise certificate is established.
  for (let i = 0; i < 4; i++) g.nodes[i].rank += 7;
  g.nodes[4].rank += 20; g.nodes[5].rank += 20; g.nodes[6].rank = 31;
  const original = structuredClone(g);
  const result = solveDotRanks(g.nodes, g.logicalEdges,
    { ...options(), dotRankIterationsPerNode: 0, maxDotRankSearchWork: 0 });
  assert.equal(result.stats.rankLowerBoundCertified, true);
  assert.equal(result.stats.rankNsSkipped, true);
  assert.equal(result.stats.rankNsStats.solverInvoked, false);
  assert.equal(result.stats.rankNsOptimal, true);
  assert.equal(result.stats.rankNsTruncated, false);
  assert.equal(result.stats.rankNsPivots, 0);
  assert.equal(result.stats.rankNsStats.searchWork, 0);
  assert.equal(result.stats.rankNsObjective, g.logicalEdges.length);
  assert.equal(span(result.coordinates, g.logicalEdges), g.logicalEdges.length);
  assert.equal(result.stats.rankComponents, 3);
  assert.equal(result.coordinates.find(node => node.id === 'g').x, 0);
  assert.deepEqual(g, original);
});

test('one non-minimum edge prevents the lower-bound shortcut even with zero search quota', () => {
  const g = graph(3, [[0, 1], [1, 2], [0, 2]]);
  const result = solveDotRanks(g.nodes, g.logicalEdges,
    { ...options(), dotRankIterationsPerNode: 0, maxDotRankSearchWork: 0 });
  assert.equal(result.stats.rankLowerBoundCertified, false);
  assert.equal(result.stats.rankNsSkipped, false);
  assert.equal(result.stats.rankNsStats.solverInvoked, true);
  assert.equal(result.stats.rankObjectiveLowerBound, 3);
  assert.equal(result.stats.rankNsObjective, 4);
  assert.equal(span(result.coordinates, g.logicalEdges), 4);
});

test('lower-bound certification retains hard errors and bounded TB work without mutating inputs', () => {
  const g = graph(4, [[0, 1], [1, 2], [2, 3]]), original = structuredClone(g);
  let fullWork = 0;
  solveDotRanks(g.nodes, g.logicalEdges, options(), amount => { fullWork += amount ?? 1; });
  for (let limit = 0; limit < fullWork; limit++) {
    const failure = new Error('certificate or TB owner failed', { cause: new Error('original budget') }); let work = 0;
    assert.throws(() => solveDotRanks(g.nodes, g.logicalEdges, options(), (amount = 1) => {
      work += amount; if (work > limit) throw failure;
    }), error => error === failure && error.cause === failure.cause);
    assert.deepEqual(g, original);
  }
  const large = graph(256, Array.from({ length: 255 }, (_, i) => [i, i + 1])); let work = 0;
  const result = solveDotRanks(large.nodes, large.logicalEdges, options(), (amount = 1) => { work += amount; });
  assert.equal(result.stats.rankNsSkipped, true);
  assert.ok(work < 30000, 'A minimum-span DAG must avoid simplex basis construction and degenerate pivots');
});
