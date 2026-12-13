import assert from 'node:assert/strict';
import test from 'node:test';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';
import { orientGraph } from '../../src/layout/anchor_layered/p1_orientation.js';
import { assignLayers } from '../../src/layout/anchor_layered/p2_layering.js';
import { buildProperGraph } from '../../src/layout/anchor_layered/proper_graph.js';
import { validateProperGraph } from '../../src/layout/anchor_layered/validate_proper.js';

const edgeId = 'path/层级\\[0]"\u0000😀\ud800';
const dummyId = (layer, role) => 'dummy:' + JSON.stringify([edgeId, layer, role]);
const cell = (id, side, port = id + '/p') => ({
  id, width: 40, height: 20, ports: [{ id: port, side, x: side === 'WEST' ? 0 : 40, y: 10 }]
});

function ranked(span, source = 'WEST', target = 'EAST', extra = []) {
  const nodes = [cell('source', source), cell('target', target), ...extra];
  const edges = [{ id: edgeId, physicalNetId: 'fan', sourcePortId: 'source/p', targetPortId: 'target/p',
    minimumLength: span, thickness: 3.5 }];
  return assignLayers(orientGraph(createCanonicalGraph({ nodes, edges })));
}

test('one-pass expansion keeps exact JSON identities, physical endpoints and layer order', () => {
  for (const span of [1, 2, 13, 71]) for (const source of ['WEST', 'EAST']) for (const target of ['WEST', 'EAST']) {
    const graph = ranked(span, source, target);
    for (const invertedPorts of [false, true]) {
      const proper = buildProperGraph(graph, { invertedPorts });
      const ids = [];
      if (invertedPorts && source === 'WEST') ids.push(dummyId(0, 'source_inverted'));
      for (let layer = 1; layer < span; layer++) ids.push(dummyId(layer, 'span'));
      if (invertedPorts && target === 'EAST') ids.push(dummyId(span, 'target_inverted'));
      const segments = Array.from({ length: ids.length + 1 }, (_, index) =>
        'segment:' + JSON.stringify([edgeId, index]));
      assert.deepEqual(proper.chains, [{ logicalEdgeId: edgeId, segmentIds: segments, dummyNodeIds: ids }]);
      assert.deepEqual(proper.edges.map(e => e.id), [...segments].sort());
      assert.deepEqual(proper.nodes.map(n => n.id), [...ids, 'source', 'target'].sort());
      const branch = ['source', ...ids, 'target'];
      for (const edge of proper.edges) {
        const i = edge.segmentIndex;
        assert.equal(edge.id, segments[i]);
        assert.equal(edge.sourceNodeId, branch[i]);
        assert.equal(edge.targetNodeId, branch[i + 1]);
        assert.equal(edge.sourcePortId, i ? ids[i - 1] + ':EAST' : 'source/p');
        assert.equal(edge.targetPortId, i < ids.length ? ids[i] + ':WEST' : 'target/p');
        assert.equal(edge.lineage, graph.edges[0].lineage);
      }
      for (const layer of proper.layers) {
        assert.deepEqual(layer.nodeIds, proper.nodes.filter(n => n.layer === layer.index).map(n => n.id));
      }
    }
  }
});

test('private dummy records stay deeply frozen and independent after a structured clone', () => {
  const graph = ranked(4);
  assert.throws(() => buildProperGraph(graph, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  const proper = buildProperGraph(graph);
  for (const node of proper.nodes.filter(n => n.kind === 'long_edge')) {
    for (const value of [node, node.ports, node.margins, node.lineage, ...node.ports,
      ...node.ports.flatMap(port => [port.anchor, port.lineage])]) assert.ok(Object.isFrozen(value));
  }
  const [a, b] = structuredClone(proper).nodes.filter(n => n.kind === 'long_edge');
  a.margins.top++;
  a.lineage.push('added');
  a.ports[0].anchor.x++;
  a.ports[0].lineage.push('added');
  assert.equal(b.margins.top, 0);
  assert.deepEqual(b.lineage, [edgeId]);
  assert.equal(a.ports[1].anchor.x, 0);
  assert.deepEqual(a.ports[1].lineage, [edgeId]);
  assert.deepEqual(b.ports[0].lineage, [edgeId]);
});

test('generated identities colliding with original endpoints still fail at proper validation', () => {
  const id = dummyId(1, 'span');
  for (const [extra, code, member] of [
    [cell(id, 'EAST'), 'duplicate-node', id],
    [cell('extra', 'WEST', id + ':WEST'), 'invalid-port', id + ':WEST']
  ]) {
    const graph = ranked(2, 'EAST', 'WEST', [extra]);
    assert.throws(() => buildProperGraph(graph), { code,
      diagnostic: { phase: 'proper', invariant: code, entityIds: [member], detail: '' } });
  }
});

test('coverage marks recheck every segment across byte boundaries on subsequent submissions', () => {
  const graph = structuredClone(buildProperGraph(ranked(71)));
  assert.equal(validateProperGraph(graph), graph);
  for (const slot of [0, 7, 8, 15, 16, 31, 32, 63, 64, graph.edges.length - 1]) {
    const segment = graph.edges[slot];
    segment.physicalNetId = 'foreign';
    assert.throws(() => validateProperGraph(graph), { code: 'broken-lineage' });
    segment.physicalNetId = 'fan';
  }
  const [chain] = graph.chains;
  const id = chain.dummyNodeIds[8];
  chain.dummyNodeIds[8] = chain.dummyNodeIds[7];
  assert.throws(() => validateProperGraph(graph), { code: 'broken-dummy-chain' });
  chain.dummyNodeIds[8] = id;
  graph.edges.push({ ...graph.edges[0], id: 'unclaimed' });
  assert.throws(() => validateProperGraph(graph), { code: 'uncovered-lineage' });
  graph.edges.pop();
  assert.equal(validateProperGraph(graph), graph);
});
