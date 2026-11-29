import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDotCoordinateProblem, applyDotCoordinates, positionDotCoordinates, DOT_COORDINATE_SOURCE } from '../../tools/research/aig_fast_layout/core_dot_coordinates.mjs';
import { prepareGraph, normalizeOptions } from '../../tools/research/aig_fast_layout/core_graph.mjs';
import { solveNetworkSimplex } from '../../tools/research/aig_fast_layout/core_network_simplex.mjs';
import { orderLayers } from '../../tools/research/aig_fast_layout/core_order.mjs';

const options = (extra = {}) => ({ ...normalizeOptions({}), dotCoordinateIterationsPerNode: 100,
  maxDotCoordinateSearchWork: 30000000, dotCoordinateSearchSize: 30, ...extra });
const measured = (id, level, width = 20, height = 10) => ({ id, level, kind: level ? 'and' : 'pi', width, height,
  shapes: [{ type: 'ellipse', cx: 0, cy: 0, rx: width / 2, ry: height / 2 }], labels: [] });
const edge = (id, source, target, slot = 0) => ({ id, source, target, slot, inverted: false });
const freeze = value => { if (value && typeof value === 'object') { Object.freeze(value); Object.values(value).forEach(freeze); } return value; };
function proper(nodes = [measured('a', 0), measured('b', 3)], edges = [edge('ab', 'a', 'b')]) {
  return prepareGraph({ nodes, edges }, options(), () => {});
}
function feasibleInitial(built) {
  const coordinates = built.problem.nodes.map(node => ({ id: node.id, x: node.initialRank }));
  const map = new Map(coordinates.map(node => [node.id, node.x]));
  const objective = built.problem.edges.reduce((sum, e) => sum + e.weight * (map.get(e.target) - map.get(e.source)), 0);
  return { coordinates, objective, pivots: 0, optimal: false, truncated: true, truncationReason: 'test-initial', stats: {} };
}

test('source auxiliary traversal follows prepended slack nodes and remains complete after ordering quota exhaustion', () => {
  const input = { nodes: [measured('a', 0), measured('b', 3)], edges: [edge('ab', 'a', 'b')] };
  const configured = options({ orderingPolicy: 'dot-source', dotCoordinateTraversal: 'source', maxOrderingWork: 0 });
  const graph = prepareGraph(input, configured, () => {});
  const ordering = orderLayers(graph, configured, () => {});
  assert.equal(ordering.searchTruncated, true);
  assert.equal(graph.dotSourceTraversal.nodes.length, graph.nodes.length);
  const built = buildDotCoordinateProblem(graph, configured);
  const ordered = [...built.problem.nodes].sort((a, b) => a.sequence - b.sequence);
  assert.deepEqual(ordered.slice(0, 3).map(n => n.id), ['s:["ab",3]', 's:["ab",2]', 's:["ab",1]']);
  assert.deepEqual(ordered.slice(3).map(n => n.id), graph.dotSourceTraversal.nodes.map(index => `p:${graph.nodes[index].id}`));
  assert.deepEqual([...built.problem.edges].sort((a, b) => a.sequence - b.sequence).map(e => e.id),
    ['s:["ab",1]:tail', 's:["ab",1]:head', 's:["ab",2]:tail', 's:["ab",2]:head', 's:["ab",3]:tail', 's:["ab",3]:head']);
  const before = JSON.stringify(built.problem), solved = solveNetworkSimplex(freeze(built.problem), { traversalPolicy: 'source' });
  const shuffled = solveNetworkSimplex({ nodes: [...built.problem.nodes].reverse(), edges: [...built.problem.edges].reverse() }, { traversalPolicy: 'source' });
  assert.deepEqual(solved, shuffled); assert.equal(JSON.stringify(built.problem), before);
  const applied = applyDotCoordinates(graph, built, solved);
  assert.equal(applied.coordinateTraversalPolicy, 'source'); assert.equal(applied.coordinateProperWeightedL1, 0);
  const missing = proper();
  assert.throws(() => buildDotCoordinateProblem(missing, configured), { code: 'AIG_DOT_COORDINATE_INPUT' });
});

test('dot auxiliary pairs reproduce singleton/virtual weights and reserve Graphviz dummy dimensions', () => {
  const graph = proper(), before = JSON.stringify(graph);
  const built = buildDotCoordinateProblem(freeze(graph), options());
  assert.deepEqual(built.segments.map(item => item.weight), [2, 4, 2]);
  assert.equal(built.stats.coordinateDummyWidth, 26); assert.equal(built.stats.coordinateDummyHeight, 1);
  assert.equal(built.nodeSep, 25); assert.equal(built.rankSep, 47);
  assert.equal(built.problem.nodes.length, graph.nodes.length + 3);
  assert.equal(built.stats.coordinateSlackNodes, 3);
  for (const e of built.problem.edges) { assert.equal(e.minLen, 1); assert.ok([2, 4].includes(e.weight)); }
  const initial = feasibleInitial(built); assert.equal(initial.objective, 2 * built.weightSum);
  assert.equal(JSON.stringify(graph), before);
  assert.equal(DOT_COORDINATE_SOURCE.version, '16.1.0'); assert.match(DOT_COORDINATE_SOURCE.absentPhase, /No straighten_vnodes/);
});

test('real-node degree classification uses all logical edges and ordinary endpoint weight stays one', () => {
  const graph = proper([measured('a', 0), measured('b', 3), measured('c', 3)],
    [edge('ab', 'a', 'b'), edge('ac', 'a', 'c')]);
  const built = buildDotCoordinateProblem(graph, options());
  assert.deepEqual(built.segments.filter(s => s.logicalId === 'ab').map(s => s.weight), [1, 4, 2]);
  assert.deepEqual(built.segments.filter(s => s.logicalId === 'ac').map(s => s.weight), [1, 4, 2]);
  const isolatedPair = buildDotCoordinateProblem(proper([measured('x', 0), measured('y', 1)], [edge('xy', 'x', 'y')]), options());
  assert.deepEqual(isolatedPair.segments.map(s => s.weight), [2]);
});

test('left-right constraints use integer ROUND and retain a quantified positive measured-envelope gap', () => {
  const graph = proper([measured('left', 0, 20.4), measured('right', 0, 20.4)], []);
  const built = buildDotCoordinateProblem(graph, options());
  assert.equal(built.problem.edges.length, 1);
  assert.equal(built.problem.edges[0].weight, 0); assert.equal(built.problem.edges[0].minLen, 45);
  assert.ok(Math.abs(built.stats.coordinateMinimumActualSeparationGap - 24.6) < 1e-9);
  assert.ok(Math.abs(built.stats.coordinateMaximumRoundShortfall - 0.4) < 1e-9);
  assert.ok(built.stats.coordinateMinimumActualSeparationGap >= built.nodeSep - 0.5);
  const result = feasibleInitial(built); applyDotCoordinates(graph, built, result);
  assert.equal(graph.nodes[1].x - graph.nodes[0].x, 45);
  assert.throws(() => buildDotCoordinateProblem(graph, options({ nodeSpacing: 0.1 })), { code: 'AIG_DOT_COORDINATE_INPUT' });
});

test('pair objective equals weighted absolute displacement plus two units per weight when slack is tight', () => {
  const graph = proper([measured('a', 0), measured('b', 3)], [edge('ab', 'a', 'b')]);
  const built = buildDotCoordinateProblem(graph, options()), result = feasibleInitial(built);
  const positions = new Map(built.properIds.map((id, i) => [id, [7, -3, 20, 0][i]]));
  for (const coordinate of result.coordinates) if (positions.has(coordinate.id)) coordinate.x = positions.get(coordinate.id);
  for (const node of built.problem.nodes.slice(built.properIds.length)) {
    const pair = built.problem.edges.filter(e => e.source === node.id);
    result.coordinates.find(value => value.id === node.id).x = Math.min(...pair.map(e => positions.get(e.target) - e.minLen));
  }
  const lookup = new Map(result.coordinates.map(value => [value.id, value.x]));
  result.objective = built.problem.edges.reduce((sum, e) => sum + e.weight * (lookup.get(e.target) - lookup.get(e.source)), 0);
  const expected = built.segments.reduce((sum, s) => sum + s.weight * Math.abs(positions.get(built.properIds[s.source]) - positions.get(built.properIds[s.target])), 0);
  const applied = applyDotCoordinates(graph, built, result);
  assert.equal(applied.coordinateProperWeightedL1, expected); assert.equal(applied.coordinateAuxObjective, expected + 2 * built.weightSum);
  assert.equal(applied.coordinateAuxExtraSlack, 0);
});

test('real network simplex aligns a free long chain and preserves fixed ranks/order and real measurements', () => {
  const graph = proper(), ranks = graph.nodes.map(node => node.rank), layers = structuredClone(graph.layers);
  const realDimensions = graph.nodes.filter(node => !node.dummy).map(node => [node.width, node.height]);
  const stats = positionDotCoordinates(graph, options());
  assert.equal(new Set(graph.nodes.map(node => node.x)).size, 1);
  assert.equal(stats.coordinateProperWeightedL1, 0); assert.equal(stats.coordinateAuxExtraSlack, 0);
  assert.equal(stats.coordinateNsOptimal, true); assert.deepEqual(graph.nodes.map(node => node.rank), ranks);
  assert.deepEqual(graph.layers, layers);
  assert.deepEqual(graph.nodes.filter(node => !node.dummy).map(node => [node.width, node.height]), realDimensions);
  assert.ok(graph.nodes.filter(node => node.dummy).every(node => node.width === 26 && node.height === 1));
  assert.deepEqual(graph.rowHeights, [10, 1, 1, 10]);
  const byRank = [...graph.nodes].sort((a, b) => a.rank - b.rank);
  assert.deepEqual(byRank.map(node => node.y), [0, -52.5, -100.5, -153]);
});

test('coordinate inputs exclude prior placement and problem/solution construction is deterministic', () => {
  const graph = proper([measured('a', 0), measured('b', 0), measured('c', 3), measured('d', 3)],
    [edge('ac', 'a', 'c'), edge('bd', 'b', 'd'), edge('ad', 'a', 'd')]);
  const before = JSON.stringify(graph), built = buildDotCoordinateProblem(graph, options());
  for (const node of graph.nodes) for (const axis of ['x', 'y']) Object.defineProperty(node, axis,
    { get() { throw new Error('Prior coordinates must never be read'); }, configurable: true });
  assert.deepEqual(buildDotCoordinateProblem(graph, options()), built);
  const a = JSON.parse(before), b = JSON.parse(before); b.logicalEdges.reverse();
  assert.deepEqual(buildDotCoordinateProblem(a, options()), buildDotCoordinateProblem(b, options()));
  positionDotCoordinates(a, options()); positionDotCoordinates(b, options());
  assert.deepEqual(a.nodes.map(n => [n.id, n.x, n.y]), b.nodes.map(n => [n.id, n.x, n.y]));
});

test('parallel chains retain explicit unmerged scope instead of pretending to reproduce class2 merging', () => {
  const graph = proper([measured('a', 0), measured('b', 3)], [edge('first', 'a', 'b'), edge('second', 'a', 'b', 1)]);
  const built = buildDotCoordinateProblem(graph, options());
  assert.equal(built.stats.coordinateParallelLogicalEdges, 1); assert.equal(built.stats.coordinateDummyNodes, 4);
  assert.deepEqual(built.segments.map(item => item.weight), [1, 4, 1, 1, 4, 1]);
  assert.match(built.stats.coordinateModelLimitations, /parallel-chain merging/);
});

test('invalid solver geometry, objective or constraints never commit partial positions or widths', () => {
  const corruptions = [
    solution => solution.coordinates.pop(),
    solution => { solution.coordinates[0].x = NaN; },
    solution => { solution.coordinates[0].x = '0'; },
    solution => { solution.coordinates[1].id = solution.coordinates[0].id; },
    solution => { solution.objective++; },
    solution => { solution.coordinates.find(n => n.id.startsWith('s:')).x = 10000; }
  ];
  for (const corrupt of corruptions) {
    const graph = proper(), built = buildDotCoordinateProblem(graph, options()), solution = feasibleInitial(built), before = JSON.stringify(graph);
    corrupt(solution); assert.throws(() => applyDotCoordinates(graph, built, solution), error => {
      assert.match(error.code, /^AIG_DOT_COORDINATE_/); assert.match(error.stack, /core_dot_coordinates/); return true;
    });
    assert.equal(JSON.stringify(graph), before);
  }
  const graph = proper(), built = buildDotCoordinateProblem(graph, options()), solution = feasibleInitial(built), before = JSON.stringify(graph);
  let calls = 0; applyDotCoordinates(structuredClone(graph), built, solution, () => { calls++; });
  const sentinel = new Error('hard work failure at final commit'); let count = 0;
  assert.throws(() => applyDotCoordinates(graph, built, solution, () => { if (++count === calls) throw sentinel; }), error => error === sentinel);
  assert.equal(JSON.stringify(graph), before);
});

test('invalid proper structure, unsupported ports/weights and original hard failures remain explicit', () => {
  for (const change of [
    graph => graph.layers[0].push(graph.layers[0][0]),
    graph => graph.layers[1].pop(),
    graph => { graph.logicalEdges[0].chain[1] = graph.logicalEdges[0].source; },
    graph => { graph.logicalEdges[0].original.weight = 2; },
    graph => { graph.logicalEdges[0].original.headPort = { x: 3 }; },
    graph => { graph.nodes[0].width = Infinity; }
  ]) {
    const graph = proper(); change(graph);
    assert.throws(() => buildDotCoordinateProblem(graph, options()), { code: 'AIG_DOT_COORDINATE_INPUT' });
  }
  const sentinel = new Error('original overall quota');
  assert.throws(() => positionDotCoordinates(proper(), options(), () => { throw sentinel; }), error => error === sentinel);
  const empty = proper([], []); const result = positionDotCoordinates(empty, options());
  assert.equal(result.coordinateAuxObjective, 0); assert.equal(result.coordinateProperNodes, 0); assert.deepEqual(empty.rowHeights, []);
});

test('auxiliary initial solution stays feasible on mixed layers and a soft solver cutoff is reported honestly', () => {
  const graph = proper([measured('a', 0), measured('b', 0), measured('c', 1), measured('d', 3)],
    [edge('ad', 'a', 'd'), edge('bc', 'b', 'c'), edge('cd', 'c', 'd')]);
  const built = buildDotCoordinateProblem(graph, options());
  const stats = applyDotCoordinates(structuredClone(graph), built, feasibleInitial(built));
  assert.equal(stats.coordinateNsOptimal, false); assert.equal(stats.coordinateNsTruncated, true);
  const result = solveNetworkSimplex(built.problem, { balance: 'lr', maxPivots: 0, maxWork: 50000000,
    maxSearchWork: 30000000, searchSize: 30 });
  const applied = applyDotCoordinates(graph, built, result);
  assert.equal(applied.coordinateAuxObjective, result.objective);
  assert.ok(applied.coordinateAuxExtraSlack >= 0);
});
