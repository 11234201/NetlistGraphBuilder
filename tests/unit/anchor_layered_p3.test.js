import assert from 'node:assert/strict';
import test from 'node:test';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';
import { orientGraph } from '../../src/layout/anchor_layered/p1_orientation.js';
import { assignLayers } from '../../src/layout/anchor_layered/p2_layering.js';
import { buildProperGraph } from '../../src/layout/anchor_layered/proper_graph.js';
import { orderLayers } from '../../src/layout/anchor_layered/p3_ordering.js';
import { countCrossings } from '../../src/layout/anchor_layered/crossing_counter.js';
import { calculatePortRanks } from '../../src/layout/anchor_layered/port_ranks.js';
import { crossingContext } from '../../src/layout/anchor_layered/crossing_counter.js';
import { referenceCrossings } from '../reference/elk_native/crossing_reference.js';
import { orderLayers as referenceOrder } from '../reference/elk_native/p3_before_h08_performance.js';
import { resolveOrderConstraints } from '../../src/layout/anchor_layered/order_constraints.js';
import { loadPhaseOracles, inputFromSnapshot } from '../helpers/elk_phase_inputs.js';
const corpus = await loadPhaseOracles();
const proper = (input) => buildProperGraph(assignLayers(orientGraph(createCanonicalGraph(input))));

function upstreamGraph(snapshot) {
  const nodes = snapshot.components.flatMap((component) => component.nodes).map((node) => ({ ...node,
    ports: [...node.ports].sort((a, b) => a.order - b.order) }));
  const ports = new Map(nodes.flatMap((node) => node.ports.map((port) => [port.id, node])));
  const layers = Array.from({ length: snapshot.metrics.layerCount }, (_, index) => ({ index,
    nodeIds: nodes.filter((node) => node.layer === index).sort((a, b) => a.order - b.order).map((node) => node.id) }));
  const edges = snapshot.components.flatMap((component) => component.edges).map((edge) => ({ ...edge,
    sourceNodeId: ports.get(edge.sourcePortId).id, targetNodeId: ports.get(edge.targetPortId).id,
    segmentKind: ports.get(edge.sourcePortId).layer === ports.get(edge.targetPortId).layer ? 'inverted_port' : 'inter_layer' }));
  return { nodes, edges, layers };
}

test('elk_native crossing counter matches upstream retained P3 graphs', () => {
  for (const oracle of corpus) {
    const snapshot = oracle.snapshots.find((entry) => entry.boundary === 'p3');
    const expected = snapshot.phaseData.events.filter((event) => event.event === 'attempt' && event.retained).at(-1).crossings;
    assert.equal(countCrossings(upstreamGraph(snapshot)), expected, oracle.fixture.caseId);
  }
});

test('elk_native complete deterministic sweeps reach ELK crossing quality on six graphs', () => {
  for (const oracle of corpus) {
    const result = orderLayers(proper(inputFromSnapshot(oracle.snapshots[0])));
    const snapshot = oracle.snapshots.find((entry) => entry.boundary === 'p3');
    const expected = snapshot.phaseData.events.filter((event) => event.event === 'attempt' && event.retained).at(-1).crossings;
    assert.ok(result.phaseData.crossings <= expected, `${oracle.fixture.caseId}: ${result.phaseData.crossings} vs ${expected}`);
    assert.equal(result.phaseData.crossings, countCrossings(result));
    for (const node of result.nodes) assert.equal(result.layers[node.layer].nodeIds[node.order], node.id);
  }
});

test('elk_native sweep evidence and fixed ports survive permutations unchanged', () => {
  for (const oracle of corpus) {
    const input = inputFromSnapshot(oracle.snapshots[0]), graph = proper(input), result = orderLayers(graph);
    assert.deepEqual(orderLayers(proper({ nodes: [...input.nodes].reverse(), edges: [...input.edges].reverse() })), result);
    for (const node of result.nodes) assert.deepEqual(node.ports, graph.nodes.find((entry) => entry.id === node.id).ports);
    const scores = new Map();
    for (const event of result.phaseData.events.filter((entry) => entry.event === 'candidate')) {
      const previous = scores.get(event.attempt) ?? Infinity;
      assert.equal(event.retained, event.crossings < previous);
      if (event.retained) scores.set(event.attempt, event.crossings);
    }
  }
});

function mixedSweepGraph(cycle = false) {
  const layers = [['l0','l1','l2','unused0','unused1'], ['r0','r1','r2','proxy','unused2']]
    .map((nodeIds, index) => ({ index, nodeIds }));
  const nodes = layers.flatMap(({ index, nodeIds }) => nodeIds.map((id) => ({
    id, layer: index, ports: [], dummyRole: id === 'proxy' ? 'target_inverted' : null
  })));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const edges = [], logicalEdges = [], chains = [];
  function connect(source, target) {
    const id = 'edge' + edges.length, sourcePortId = id + '-s', targetPortId = id + '-t';
    const local = byId.get(source).layer === byId.get(target).layer;
    byId.get(source).ports.push({ id: sourcePortId, nodeId: source, side: local ? 'WEST' : 'EAST' });
    byId.get(target).ports.push({ id: targetPortId, nodeId: target, side: 'WEST' });
    logicalEdges.push({ id, sourcePortId, targetPortId });
    edges.push({ id, logicalEdgeId: id, sourceNodeId: source, targetNodeId: target, sourcePortId, targetPortId,
      lineage: [id], segmentKind: local ? 'inverted_port' : 'inter_layer' });
    chains.push({ logicalEdgeId: id, segmentIds: [id], dummyNodeIds: [] });
  }
  // Distinct ports on K3,3 force multiple sweeps. Disconnected nodes exercise
  // interpolation while the proxy inherits an in-layer barycenter.
  for (const left of ['l0','l1','l2']) for (const right of ['r0','r1','r2']) connect(left, right);
  connect('r0', 'proxy');
  if (cycle) connect('proxy', 'r0');
  return { layers, nodes, edges, logicalEdges, chains, inputDigest: '00000000',
    options: { randomSeed: 0, thoroughness: 4 }, orderConstraints: [{ before: 'unused0', after: 'unused1' }] };
}

test('prepared port and node slots preserve each sweep, random draw order and retained candidate', () => {
  const graph = mixedSweepGraph();
  for (const orderingDigest of ['00000000', '00000400']) {
    const expected = referenceOrder(graph, { orderingDigest });
    const candidates = expected.phaseData.events.filter((event) => event.event === 'candidate');
    assert.deepEqual(new Set(candidates.map((event) => event.model)), new Set(['layer_total', 'node_relative']));
    assert.deepEqual(new Set(candidates.map((event) => event.forward)), new Set([true, false]));
    assert.deepEqual(orderLayers(graph, { orderingDigest }), expected);
    assert.deepEqual(orderLayers(graph, { orderingDigest, observe: false }).layers, expected.layers);
  }
  for (const oracle of corpus) {
    const input = proper(inputFromSnapshot(oracle.snapshots[0]));
    assert.deepEqual(orderLayers(input), referenceOrder(input), oracle.fixture.caseId);
  }
});

test('reused sweep state retains cycle diagnostics and cancellation', () => {
  const cyclic = mixedSweepGraph(true);
  assert.throws(() => orderLayers(cyclic), {
    name: 'AnchorLayeredPhaseError', code: 'in-layer-cycle',
    diagnostic: { phase: 'p3', invariant: 'in-layer-cycle', entityIds: ['r0'], detail: '' }
  });
  assert.throws(() => orderLayers(cyclic, { signal: { aborted: true } }), { name: 'AbortError' });
});

test('elk_native fixed input ranks reverse WEST clockwise order in both models', () => {
  const graph = proper(inputFromSnapshot(corpus.find((entry) => entry.fixture.caseId === 'multi_port_fanout_hyperedge').snapshots[0]));
  const context = crossingContext(graph), node = graph.nodes.find((entry) => entry.id === 'f');
  for (const model of ['node_relative', 'layer_total']) {
    const ranks = calculatePortRanks(['f'], context, false, model);
    const clockwise = node.ports.filter((port) => port.side === 'WEST');
    assert.ok(clockwise.every((port, i) => i === 0 || ranks.get(clockwise[i - 1].id) > ranks.get(port.id)));
  }
});

test('port ranks count isolated nodes only in node-relative mode and skip unused ports', () => {
  const nodes = new Map([['a', ['p', 'unused', 'q']], ['b', []], ['c', ['r']]]
    .map(([id, ports]) => [id, { ports: ports.map((id) => ({ id })) }]));
  const active = new Map([['p', [1]], ['q', [1]], ['r', [1]], ['unused', []]]);
  const ranks = (forward, model) => [...calculatePortRanks(['a', 'b', 'c'],
    { nodes, outgoing: active, incoming: active }, forward, model)];
  assert.deepEqual(ranks(true, 'node_relative'), [['p', 1/3], ['q', 2/3], ['r', 2.5]]);
  assert.deepEqual(ranks(false, 'node_relative'), [['p', 2/3], ['q', 1/3], ['r', 2.5]]);
  assert.deepEqual(ranks(true, 'layer_total'), [['p', 1], ['q', 2], ['r', 3]]);
  assert.deepEqual(ranks(false, 'layer_total'), [['p', 2], ['q', 1], ['r', 3]]);
});

test('elk_native indexed counter matches independent pair reference for many complete orders', () => {
  let seed = 8123;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed; };
  for (const oracle of corpus) {
    const graph = proper(inputFromSnapshot(oracle.snapshots[0]));
    for (let trial = 0; trial < 32; trial++) {
      const layers = graph.layers.map((layer) => ({ ...layer, nodeIds: [...layer.nodeIds] }));
      for (const layer of layers) for (let i = layer.nodeIds.length - 1; i > 0; i--) {
        const j = random() % (i + 1); [layer.nodeIds[i], layer.nodeIds[j]] = [layer.nodeIds[j], layer.nodeIds[i]];
      }
      const shuffled = { ...graph, layers };
      assert.equal(countCrossings(shuffled), referenceCrossings(shuffled), `${oracle.fixture.caseId}/${trial}`);
    }
  }
});

test('elk_native weighted successor groups resolve violations and reject cycles', () => {
  const states = new Map([['a', { sum: 4, degree: 2, value: 2 }],
    ['b', { sum: 0, degree: 1, value: 0 }], ['c', { sum: 3, degree: 2, value: 1.5 }]]);
  assert.deepEqual(resolveOrderConstraints(['b','c','a'], states, [{ before: 'a', after: 'b' }]), ['a','b','c']);
  assert.throws(() => resolveOrderConstraints(['b','c','a'], states,
    [{ before: 'a', after: 'b' }, { before: 'b', after: 'a' }]), /cyclic-order-constraint/);
});
