import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';
import { orientGraph } from '../../src/layout/anchor_layered/p1_orientation.js';
import { assignLayers } from '../../src/layout/anchor_layered/p2_layering.js';
import { buildProperGraph } from '../../src/layout/anchor_layered/proper_graph.js';
import { orderLayers } from '../../src/layout/anchor_layered/p3_ordering.js';
import { createSweepIndex, createBarycenters } from '../../src/layout/anchor_layered/sweep_index.js';
import { createSweepCrossingCounter, indexedSweepCounter } from '../../src/layout/anchor_layered/crossing_counter.js';
import { calculatePortRanks } from '../../src/layout/anchor_layered/port_ranks.js';
import { orderLayers as referenceOrder } from '../reference/elk_native/p3_before_h08_performance.js';
import { crossingContext, countCrossings } from '../reference/elk_native/crossing_counter_baseline.js';
import { inputFromSnapshot, loadPhaseOracles } from '../helpers/elk_phase_inputs.js';

function permutation(seed) {
  return values => {
    const result = values.slice();
    for (let i = result.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = seed % (i + 1);
      [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
  };
}

// Each adjacent pair of wide layers has a K3,3 on distinct terminals,
// a separate shared-port hyperedge and parallel branches. Local dependencies
// on both sides interleave with the fixed-layer ranks, including on one port.
function mixedGraph(widths, seed) {
  const shuffle = permutation(seed);
  const rows = widths.map((width, layer) => Array.from({ length: width }, (_, i) => {
    const id = ['a"', 'a+', 'a\\', '中', '😀'][i % 5] + '/' + layer + '/' + i;
    const ports = i >= 5 ? [] : Array.from({ length: 8 }, (_, j) =>
      ({ id: id + '/p' + j, nodeId: id, side: j % 2 ? 'WEST' : 'EAST' }));
    return { id, layer, ports, dummyRole: i === 3 ? 'source_inverted' : i === 4 ? 'target_inverted' : null };
  }));
  const edges = [], logicalEdges = [], chains = [], orderConstraints = [];
  function connect(a, from, b, to) {
    const id = 'e' + edges.length;
    const sourcePortId = a.ports[from].id, targetPortId = b.ports[to].id;
    logicalEdges.push({ id, sourcePortId, targetPortId });
    edges.push({ id, sourcePortId, targetPortId, sourceNodeId: a.id, targetNodeId: b.id,
      logicalEdgeId: id, lineage: [id], segmentKind: a.layer === b.layer ? 'inverted_port' : 'inter_layer' });
    chains.push({ logicalEdgeId: id, segmentIds: [id], dummyNodeIds: [] });
  }
  for (const [rank, row] of rows.entries()) {
    const left = rows[rank - 1] ?? [];
    for (let i = 0; i < Math.min(3, left.length); i++) {
      for (let j = 0; j < Math.min(3, row.length); j++) connect(left[i], j * 2, row[j], i * 2 + 1);
    }
    if (left.length >= 5 && row.length >= 5) {
      for (const [a, b] of [[0, 0], [1, 1], [1, 0], [2, 1], [2, 1], [3, 4], [4, 3]]) {
        connect(left[a], 6, row[b], 7);
      }
    }
    if (row.length >= 5) {
      connect(row[0], 1, row[3], 1);
      connect(row[1], 3, row[4], 3);
      connect(row[1], 3, row[4], 3);
      connect(row[2], 0, row[3], 0);
      connect(row[3], 2, row[4], 2);
    }
    if (row.length >= 7) orderConstraints.push({ before: row[5].id, after: row[6].id });
  }
  for (const node of rows.flat()) node.ports = shuffle(node.ports);
  const layers = rows.map((row, index) => ({ index, nodeIds: shuffle(row.map(node => node.id)) }));
  return { layers, nodes: shuffle(rows.flat()), edges: shuffle(edges), logicalEdges, chains, orderConstraints,
    inputDigest: '00000000', options: { randomSeed: 0, thoroughness: 4 } };
}

function checkScores(graph, seed) {
  const context = crossingContext(graph), index = createSweepIndex(graph);
  const scored = indexedSweepCounter(graph, index);
  const shuffle = permutation(seed);
  const original = graph.layers.map(layer => layer.nodeIds);
  const check = layers => {
    const expected = countCrossings(graph, layers, context);
    const slots = layers.map(ids => ids.map(id => index.byId.get(id)));
    assert.equal(scored(slots), expected);
  };
  check(original);
  for (let i = 0; i < 12; i++) check(original.map(shuffle));
  check(original);
}

test('ordinal sweep counter matches pinned public-ID crossing scores on repeated layer permutations', async () => {
  for (const oracle of await loadPhaseOracles()) {
    const input = inputFromSnapshot(oracle.snapshots[0]);
    checkScores(buildProperGraph(assignLayers(orientGraph(createCanonicalGraph(input)))), 42);
  }
  for (const widths of [[], [0], [1], [0, 1, 7, 0, 11], [8, 7, 5, 1, 8, 10], [3, 9, 6, 12]]) {
    for (let seed = 0; seed < 4; seed++) checkScores(mixedGraph(widths, seed), seed + 2);
  }
});

test('the public sweep counter honors an explicitly supplied boundary context', () => {
  const graph = mixedGraph([3, 3], 12);
  const layers = graph.layers.map(layer => layer.nodeIds);
  const context = crossingContext(graph);
  assert.ok(countCrossings(graph, layers, context) > 0);
  context.boundaries[0] = [];
  assert.equal(createSweepCrossingCounter(graph, context)(layers), 0);
});

test('both ordinal sweep directions preserve mixed local ranks, tie decisions, group modes and observer copies', () => {
  const directions = new Set(), models = new Set();
  for (const seed of [0, 1, 23, 100]) {
    const graph = mixedGraph([8, 7, 5, 1, 8, 10], seed), before = structuredClone(graph);
    const bandsByRank = new Map(graph.layers.filter(layer => layer.nodeIds.length >= 5).map(layer => {
      const nodeIds = layer.nodeIds.slice(0, 5);
      const membership = new Map(nodeIds.map((id, i) => [id, String(i % 2)]));
      return [layer.index, [{ nodeIds, membership }]];
    }));
    const context = crossingContext(graph);
    for (const layoutUnits of [undefined, false, true]) {
      const options = { orderingDigest: seed % 2 ? '00000400' : '00000000',
        ...(layoutUnits !== undefined && { groupContext: { bandsByRank }, layoutUnits }) };
      const expected = referenceOrder(graph, options);
      const observed = orderLayers(graph, options);
      assert.deepEqual(observed, expected);
      const hidden = orderLayers(graph, { ...options, observe: false });
      assert.deepEqual(hidden, { ...expected, phaseData: { ...expected.phaseData, events: [] } });
      const sweeps = observed.phaseData.events.filter(event => event.event === 'candidate');
      assert.ok(sweeps.length > 1);
      for (const [i, sweep] of sweeps.entries()) {
        directions.add(sweep.forward);
        models.add(sweep.model);
        assert.equal(sweep.crossings, countCrossings(graph, sweep.layers, context));
        assert.ok(Object.isFrozen(sweep.layers[0]));
        if (i) assert.notEqual(sweep.layers[0], sweeps[i - 1].layers[0]);
      }
    }
    assert.deepEqual(graph, before);
  }
  assert.deepEqual(directions, new Set([true, false]));
  assert.deepEqual(models, new Set(['layer_total', 'node_relative']));
});

test('ordinal ports and CSR incidence preserve ranks beyond 16 bits, including unused ports and repeated endpoints', () => {
  const count = 65537;
  const nodes = [
    { id: 's', layer: 0, ports: Array.from({ length: count }, (_, i) => ({ id: 'o' + i, side: 'EAST' })) },
    ...['a', 'b'].map(id => ({ id, layer: 1, ports: [{ id: 'i' + id, side: 'WEST' }] }))
  ];
  const edges = Array.from({ length: count }, (_, i) => ({ id: 'e' + i, sourceNodeId: 's',
    sourcePortId: i ? 'o0' : 'o65536', targetNodeId: i ? 'b' : 'a', targetPortId: i ? 'ib' : 'ia',
    segmentKind: 'inter_layer' }));
  const graph = { nodes, edges, layers: [{ index: 0, nodeIds: ['s'] }, { index: 1, nodeIds: ['a', 'b'] }] };
  const index = createSweepIndex(graph), counter = indexedSweepCounter(graph, index);
  assert.equal(counter([[0], [1, 2]]), 1);
  assert.equal(counter([[0], [2, 1]]), 0);
  const centers = createBarycenters(index, () => 0.5, 0.07);
  for (const model of ['node_relative', 'layer_total']) {
    const free = [1, 2];
    centers.sort(free, [0], true, true, model);
    assert.deepEqual(free, [2, 1]);
    assert.equal(centers.states.get('b').degree, count - 1);
    assert.equal(centers.states.get('a').value, model === 'node_relative' ? 2 / 3 : 2);
    centers.sort([0], free, false, false, model);
    assert.equal(centers.states.get('s').degree, count);
  }
});

test('fractional ranks, local recursion and per-port repeat visits consume exact sums and draws in both directions', () => {
  for (const forward of [true, false]) for (const model of ['node_relative', 'layer_total']) {
    const node = (id, fixed, names) => ({ id, layer: Number(fixed !== forward), ports: names.map(name => ({
      id: name, nodeId: id, side: fixed === forward ? 'EAST' : 'WEST'
    })) });
    const nodes = [node('fixed', true, ['x0', 'idle', 'x1', 'x2', 'x3']),
      node('free', false, ['v0', 'v1']), node('proxy', false, ['p'])];
    const owner = new Map(nodes.flatMap(item => item.ports.map(port => [port.id, item.id])));
    const links = [['x1','p'], ['x2','v0'], ['p','v0'], ['x0','v0'], ['x3','p'], ['x2','v0'], ['x1','v1']];
    const edges = links.map(([a, b], i) => {
      const source = forward ? a : b, target = forward ? b : a;
      return { id: 'e' + i, sourcePortId: source, targetPortId: target,
        sourceNodeId: owner.get(source), targetNodeId: owner.get(target),
        segmentKind: a === 'p' ? 'inverted_port' : 'inter_layer' };
    });
    const graph = { nodes, edges, layers: [{}, {}] };
    const ranks = calculatePortRanks(['fixed'], crossingContext(graph), forward, model);
    const draws = [0.875, 0.0625];
    const sweep = createBarycenters(createSweepIndex(graph), () => draws.shift(), 0.07);
    sweep.sort([1, 2], [0], forward, true, model);
    const proxy = ranks.get('x1') + ranks.get('x3') + (0.875 - 0.5) * 0.07;
    const sum = ranks.get('x2') + proxy + ranks.get('x0') + ranks.get('x2') + ranks.get('x1') + (0.0625 - 0.5) * 0.07;
    assert.deepEqual(sweep.states.get('proxy'), { sum: proxy, degree: 2, value: proxy / 2 });
    assert.deepEqual(sweep.states.get('free'), { sum, degree: 6, value: sum / 6 });
    assert.equal(draws.length, 0);
  }
});

test('node ordinals do not change order-chain events or a long thin sweep', () => {
  const graph = mixedGraph([5, 5, 5], 413);
  graph.orderChains = [graph.layers.flatMap(layer => layer.nodeIds.slice(0, 3))];
  const result = orderLayers(graph);
  const permuted = orderLayers({ ...graph, nodes: graph.nodes.toReversed() });
  assert.deepEqual(permuted.layers, result.layers);
  assert.deepEqual(permuted.phaseData.events, result.phaseData.events);
  for (const event of result.phaseData.events) if (event.event === 'candidate') {
    for (const { index, nodeIds } of graph.layers) {
      const [a, b, c] = nodeIds.slice(0, 3).map(id => event.layers[index].indexOf(id));
      assert.ok((a < b && b < c) || (a > b && b > c));
    }
  }
  const narrow = mixedGraph(Array(512).fill(1), 81);
  assert.deepEqual(orderLayers(narrow), referenceOrder(narrow));
});

test('long node and port IDs sharing the same suffix retain distinct sweep identities', () => {
  const graph = mixedGraph([3, 3], 12);
  const prefix = 'x'.repeat(16384), suffix = '中'.repeat(64);
  const rename = id => prefix + id + suffix;
  for (const layer of graph.layers) layer.nodeIds = layer.nodeIds.map(rename);
  for (const node of graph.nodes) {
    node.id = rename(node.id);
    for (const port of node.ports) {
      port.id = rename(port.id);
      port.nodeId = node.id;
    }
  }
  for (const edge of [...graph.edges, ...graph.logicalEdges]) {
    edge.sourcePortId = rename(edge.sourcePortId);
    edge.targetPortId = rename(edge.targetPortId);
  }
  for (const edge of graph.edges) {
    edge.sourceNodeId = rename(edge.sourceNodeId);
    edge.targetNodeId = rename(edge.targetNodeId);
  }
  checkScores(graph, 4);
  assert.deepEqual(orderLayers(graph), referenceOrder(graph));
});
