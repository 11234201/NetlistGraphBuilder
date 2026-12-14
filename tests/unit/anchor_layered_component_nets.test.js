import assert from 'node:assert/strict';
import test from 'node:test';
import { layoutGraph } from '../../src/layout/anchor_layered/anchor.js';
import { withStructuralOrdering } from '../../src/layout/anchor_layered/anchor_profile.js';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';
import { connectedComponents } from '../../src/layout/anchor_layered/components.js';
import { componentInputs, componentView } from '../../src/layout/anchor_layered/component_views.js';

const cell = id => ({ id, width: 40, height: 20, ports: [
  { id: id + 'L', side: 'WEST', x: 0, y: 10 }, { id: id + 'R', side: 'EAST', x: 40, y: 10 }
] });
const edge = (id, physicalNetId, from, to) => ({ id, physicalNetId,
  sourcePortId: from + 'R', targetPortId: to + 'L' });

function partition(input) {
  const graph = createCanonicalGraph(input);
  const members = connectedComponents(graph.nodes, graph.edges);
  const inputs = componentInputs(graph, members);
  const first = { inputs, physicalNets: graph.physicalNets, edgeCount: graph.edges.length + graph.selfLoops.length };
  const ordinary = componentView(componentInputs(graph, members)[0], graph);
  return { graph, inputs, first, ordinary };
}

test('first-component subtraction preserves interleaved loops, long IDs, chain order and both digests', () => {
  const suffix = 'x'.repeat(16384);
  const input = {
    nodes: ['a', 'b', 'c', 'd', 'x', 'y', 'z'].map(cell),
    edges: [
      edge('e1', 'mixed', 'a', 'b'), edge('e2', 'mixed', 'x', 'y'),
      edge('e3', 'mixed', 'a', 'a'), edge('e4', 'mixed', 'y', 'y'),
      edge('0', 'split', 'x', 'x'), edge('1', 'split', 'b', 'c'),
      edge('z' + suffix, 'other', 'z', 'z'), edge('a' + suffix, 'local', 'c', 'd'),
      ...['\u0000', 'A', 'a', '中', '9'].map(id => edge('extra:' + id, id, 'a', 'b'))
    ],
    orderChains: [['x', 'a', 'b'], ['c', 'd', 'y']]
  };
  for (const data of [input, { ...input, nodes: input.nodes.toReversed(), edges: input.edges.toReversed() }]) {
    const { graph, inputs, first, ordinary } = partition(data);
    const before = structuredClone(graph);
    const view = componentView(inputs[0], graph, undefined, first);
    assert.deepEqual(withStructuralOrdering(view), withStructuralOrdering(ordinary));
    assert.deepEqual(view.orderChains, [['a', 'b'], ['c', 'd']]);
    const local = new Map(view.physicalNets.map(net => [net.id, net]));
    assert.deepEqual(local.get('mixed').edgeIds, ['e1', 'e3']);
    assert.deepEqual(local.get('split').edgeIds, ['1']);
    assert.equal(local.has('other'), false);
    for (const net of graph.physicalNets) {
      if (!local.has(net.id)) continue;
      assert.equal(local.get(net.id) === net, !['mixed', 'split'].includes(net.id));
      assert.ok(Object.isFrozen(local.get(net.id).edgeIds));
    }
    assert.deepEqual(graph, before);
    inputs[0] = null;
    const next = componentView(inputs[1], graph);
    assert.deepEqual(next.physicalNets, [{ id: 'mixed', edgeIds: ['e2', 'e4'] }, { id: 'split', edgeIds: ['0'] }]);
  }
});

test('zero outside edges reuse the full table and the 2D >= G fallback never examines tail groups', () => {
  for (const count of [0, 1, 2]) {
    const { graph, inputs, first, ordinary } = partition({
      nodes: ['a', 'b', 'x'].map(cell),
      edges: [edge('one', 'n', 'a', 'b'),
        ...Array.from({ length: count }, (_, i) => edge('x' + i, 'outside', 'x', 'x'))]
    });
    Object.defineProperty(inputs, 1, { get() { throw new Error('unexpected tail scan'); } });
    const view = componentView(inputs[0], graph, undefined, first);
    assert.deepEqual(view, ordinary);
    assert.equal(view.physicalNets === graph.physicalNets, count === 0);
    assert.equal(view.physicalNets[0] === graph.physicalNets[0], count === 0);
    assert.notEqual(ordinary.physicalNets[0], graph.physicalNets[0]);
  }
});

test('observed component nets remain independent of the final result across cancellation and replay', async () => {
  const input = { nodes: ['a', 'b', 'c', 'x', 'y'].map(cell),
    edges: [edge('1', 'first', 'a', 'b'), edge('2', 'second', 'b', 'c'), edge('3', 'last', 'x', 'y')] };
  const before = structuredClone(input), controller = new AbortController();
  await assert.rejects(layoutGraph(input, { signal: controller.signal, yieldControl() { controller.abort(); } }),
    { name: 'AbortError' });
  const phases = [];
  const result = await layoutGraph(input, { onPhase(graph) { if (graph.phase === 'p0') phases.push(graph); } });
  assert.equal(phases.length, 2);
  assert.deepEqual(result, await layoutGraph(input));
  assert.deepEqual(result, await layoutGraph({ nodes: input.nodes.toReversed(), edges: input.edges.toReversed() }));
  const copy = structuredClone({ phases, result });
  copy.phases[0].physicalNets[0].edgeIds.push('changed');
  assert.deepEqual(copy.result, result);
  assert.deepEqual(copy.phases[1], phases[1]);
  assert.deepEqual(input, before);
});
