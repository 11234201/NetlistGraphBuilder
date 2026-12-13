import assert from 'node:assert/strict';
import test from 'node:test';
import { layoutGraph } from '../../src/layout/anchor_layered/index.js';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';
import { orientGraph } from '../../src/layout/anchor_layered/p1_orientation.js';
import { assignLayers } from '../../src/layout/anchor_layered/p2_layering.js';
import { buildProperGraph } from '../../src/layout/anchor_layered/proper_graph.js';
import { orderLayers } from '../../src/layout/anchor_layered/p3_ordering.js';
import { mergeHyperedgeDummies } from '../../src/layout/anchor_layered/hyperedge_merge.js';
import { freezeRecord } from '../../src/layout/anchor_layered/protocol.js';

// a and b share the upper source port. c stays below the pair on both cuts.
function branches() {
  const end = (id, side, count) => ({ id, width: 40, height: 40,
    ports: Array.from({ length: count }, (_, i) =>
      ({ id: id + i, side, x: side === 'EAST' ? 40 : 0, y: (i + 1) * 10 })) });
  return { nodes: [end('s', 'EAST', 2), end('t', 'WEST', 3)],
    edges: ['a', 'b', 'c'].map((id, i) => ({ id, minimumLength: 2,
      sourcePortId: i < 2 ? 's0' : 's1', targetPortId: 't' + i, physicalNetId: i < 2 ? 'fan' : 'other' })) };
}

const split = input => buildProperGraph(assignLayers(orientGraph(createCanonicalGraph(input))));
const node = (graph, id) => graph.nodes.find(entry => entry.id === id);

function assertFrozen(value) {
  if (!value || typeof value !== 'object') return;
  assert.ok(Object.isFrozen(value));
  for (const child of Object.values(value)) assertFrozen(child);
}

test('ordered no-op merge shares the unconsumed dummies and both of their ports', () => {
  const input = branches();
  input.edges.splice(1, 1);
  const graph = orderLayers(split(input), { observe: false });
  const merged = mergeHyperedgeDummies(graph);
  assert.deepEqual(merged.mergeEquivalences, []);
  assert.equal(merged.layers[1], graph.layers[1]);
  assert.equal(merged.layers[1].nodeIds.length, 2);
  for (const id of graph.layers[1].nodeIds) {
    const original = node(graph, id), current = node(merged, id);
    assert.equal(current, original);
    assert.equal(current.ports[0], original.ports[0]);
    assert.equal(current.ports[1], original.ports[1]);
  }
});

test('ordered merge replaces the representative, shifts its successor and shares untouched records', () => {
  const graph = orderLayers(split(branches()));
  const before = structuredClone(graph);
  const [a, b, c] = graph.chains.map(chain => node(graph, chain.dummyNodeIds[0]));
  assert.deepEqual(graph.layers[1].nodeIds, [a.id, b.id, c.id]);
  const merged = mergeHyperedgeDummies(graph);
  assert.deepEqual(merged.layers[1].nodeIds, [a.id, c.id]);
  assert.equal(merged.layers[0], graph.layers[0]);
  assert.equal(merged.layers[2], graph.layers[2]);
  assert.notEqual(merged.layers[1], graph.layers[1]);
  const representative = node(merged, a.id), shifted = node(merged, c.id);
  assert.notEqual(representative, a);
  assert.deepEqual(representative.lineage, ['a', 'b']);
  assert.deepEqual(shifted, { ...c, order: 1 });
  assert.notEqual(shifted, c);
  assert.equal(node(merged, 's'), node(graph, 's'));
  for (const i of [0, 1]) {
    assert.equal(node(merged, 's').ports[i], node(graph, 's').ports[i]);
    assert.equal(shifted.ports[i], c.ports[i]);
    assert.notEqual(representative.ports[i], a.ports[i]);
    assert.deepEqual(representative.ports[i], { ...a.ports[i], lineage: ['a', 'b'] });
  }
  for (const records of ['edges', 'chains']) {
    assert.equal(merged[records].length, graph[records].length);
    graph[records].forEach((original, i) => {
      const current = merged[records][i];
      assert.equal(current.logicalEdgeId, original.logicalEdgeId);
      assert.equal(current === original, original.logicalEdgeId !== 'b');
    });
  }
  assertFrozen(merged);
  assert.deepEqual(graph, before);
});

test('a mutable or shallow-frozen P3 replay stays writable below its root and isolated after merging', () => {
  const ordered = orderLayers(split(branches()));
  const expected = mergeHyperedgeDummies(ordered);
  for (const shallow of [false, true]) {
    const graph = structuredClone(ordered);
    if (shallow) Object.freeze(graph);
    const merged = mergeHyperedgeDummies(graph);
    assert.deepEqual(graph, ordered);
    assert.equal(Object.isFrozen(graph), shallow);
    assertFrozen(merged);
    const consumed = node(graph, graph.layers[1].nodeIds[1]);
    consumed.lineage.push('extra');
    node(graph, 's').ports[0].anchor.x++;
    graph.logicalEdges[0].lineage[0] = 'foreign';
    graph.edges[0].lineage[0] = 'foreign';
    graph.chains[1].segmentIds.pop();
    graph.layers[0].nodeIds.pop();
    graph.physicalNets[0].edgeIds.pop();
    graph.options.randomSeed++;
    assert.deepEqual(merged, expected);
  }
});

test('ordering an external frozen graph cannot turn a live accessor into trusted immutable data', () => {
  const graph = structuredClone(split(branches()));
  const anchor = node(graph, 's').ports[0].anchor;
  let x = anchor.x, weight = graph.logicalEdges[0].weight;
  Object.defineProperty(anchor, 'x', { enumerable: true, get: () => x });
  Object.defineProperty(graph.logicalEdges[0], 'weight', { enumerable: true, get: () => weight });
  const ordered = orderLayers(freezeRecord(graph));
  const expected = mergeHyperedgeDummies(structuredClone(ordered));
  const merged = mergeHyperedgeDummies(ordered);
  x += 2;
  weight += 3;
  assert.equal(anchor.x, x);
  assert.deepEqual(merged, expected);
  assertFrozen(merged);
});

test('hidden coordinates and array accessors from P2 stay isolated through expansion and P3', () => {
  const ranked = structuredClone(assignLayers(orientGraph(createCanonicalGraph(branches()))));
  const ports = node(ranked, 's').ports;
  let x = 11;
  Object.defineProperty(ports[0].anchor, 'x', { enumerable: false, get: () => x });
  Object.defineProperty(ports, 'extra', { enumerable: true, get: () => x + 1 });
  const graph = orderLayers(buildProperGraph(freezeRecord(ranked)));
  const merged = mergeHyperedgeDummies(graph);
  x = 42;
  assert.equal(ports[0].anchor.x, 42);
  assert.equal(node(merged, 's').ports[0].anchor.x, 11);
  assert.equal(node(merged, 's').ports.extra, 12);
  assertFrozen(merged);
});

test('reusing segment arrays rechecks chains and the last inverted owner before copying other fields', () => {
  const input = branches();
  Object.assign(input.nodes[1].ports[1], { side: 'EAST', x: 40 });
  const graph = Object.freeze(structuredClone(split(input)));
  const expected = mergeHyperedgeDummies(graph);
  const chain = graph.chains[1], owner = node(graph, chain.dummyNodeIds.at(-1));
  const reject = (code, id) => assert.throws(() => mergeHyperedgeDummies(graph), {
    code, diagnostic: { phase: 'proper', invariant: code, entityIds: [id], detail: '' }
  });
  const first = chain.dummyNodeIds[0];
  chain.dummyNodeIds[0] = owner.id;
  reject('broken-dummy-chain', 'b');
  chain.dummyNodeIds[0] = first;
  assert.equal(owner.dummyRole, 'target_inverted');
  owner.dummyRole = 'span';
  reject('unowned-in-layer-segment', chain.segmentIds.at(-1));
  owner.dummyRole = 'target_inverted';
  assert.deepEqual(mergeHyperedgeDummies(graph), expected);

  const invalid = { ...graph, nodes: [...graph.nodes, graph.nodes[0]],
    get options() { throw new Error('premature policy read'); } };
  assert.throws(() => mergeHyperedgeDummies(invalid), { code: 'duplicate-node' });
});

test('external replay preserves root errors without inspecting superseded phase evidence', () => {
  const graph = structuredClone(orderLayers(split(branches())));
  const expected = mergeHyperedgeDummies(graph);
  const failure = new Error('inaccessible phase data', { cause: new Error('detached') });
  const fail = () => { throw failure; };
  Object.defineProperty(graph.phaseData, 'portOrders', { get: fail });
  graph.mergeEquivalences = [Object.defineProperty({}, 'stale', { enumerable: true, get: fail })];
  assert.equal(JSON.stringify(mergeHyperedgeDummies(graph)), JSON.stringify(expected));
  Object.defineProperty(graph, 'phaseData', { get: fail });
  assert.throws(() => mergeHyperedgeDummies(graph), error => error === failure);
});

test('phase observers retain the original P3 even after grouped AnchorLayered merge and routing', async () => {
  const input = branches();
  input.edges.pop();
  const options = { profile: 'anchor', orderGroups: [{ nodeId: 's', membershipKey: 'root' }] };
  let ordered, before, merged;
  const result = await layoutGraph(input, { ...options, async onPhase(graph) {
    if (graph.phase === 'p3') {
      ordered = graph;
      before = structuredClone(graph);
      await Promise.resolve();
    }
    if (graph.phase === 'hyperedge_merge') merged = graph;
  } });
  assert.equal(merged.phaseData.mergedDummyCount, 1);
  assert.equal(ordered.layers[1].nodeIds.length, 2);
  assertFrozen(ordered);
  assertFrozen(merged);
  assert.deepEqual(ordered, before);
  assert.deepEqual(merged, mergeHyperedgeDummies(before));
  assert.deepEqual(result, await layoutGraph(input, options));
});
