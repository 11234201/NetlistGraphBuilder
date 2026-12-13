import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';
import { normalizeAnchorProfile, withStructuralOrdering } from '../../src/layout/anchor_layered/anchor_profile.js';
import { jsonChunks } from '../../src/layout/anchor_layered/json_stream.js';
import { jsonDigest } from '../../src/layout/anchor_layered/json_digest.js';

const reference = record => 'sha256:' + createHash('sha256').update(JSON.stringify(record)).digest('hex');

test('JSON chunks preserve native escapes, order, omitted values and split scalar boundaries', () => {
  const long = 'a'.repeat(8191) + '😀' + '\ud800'.repeat(8300) + '\udc00' + '"\\\r\n\0';
  const values = [long, { [long]: 1, a: -0, b: Infinity, empty: undefined,
    10: 2, 2: 1, items: [undefined, , 'x', 0.0000001, NaN, -3.2e30, null, false, long] },
    Array.from({ length: 33000 }, (_, i) => ['层', i, 'x\ud800', true])];
  for (const value of values) {
    for (const compact of [false, true]) {
      const pieces = [...jsonChunks(value, compact)];
      assert.ok(pieces.every(s => s.length <= 6 * 8192 + 2));
      assert.equal(pieces.join(''), JSON.stringify(value));
    }
    assert.equal(jsonDigest(value), reference(value));
  }
});

test('three protocol digests match the frozen legacy projections, including order chains and self loops', () => {
  const suffix = 'a'.repeat(8191) + '😀x\ud800';
  const names = ['0', 'b', suffix, '分组"\n'];
  const nodes = names.map((id, i) => ({
    id, displayName: 'label-' + id, nodeSpacing: { vertical: 3 }, width: 7, height: 7,
    ports: Array.from({ length: i ? 2 : 400 }, (_, j) =>
      ({ id: id + j, side: j ? 'EAST' : 'WEST', x: j ? 7 : 0, y: 1, order: j }))
  }));
  const edges = Array.from({ length: 1200 }, (_, i) => ({ id: 'net-' + i, physicalNetId: 'fan',
    sourcePortId: '01', targetPortId: names[i % 2] + '0' }));
  const input = { nodes, edges, orderChains: [names] };
  const graph = createCanonicalGraph(input);
  const { contractVersion, edges: normal, selfLoops, orderChains, physicalNets, options } = graph;
  assert.equal(graph.inputDigest, reference({ contractVersion, nodes: graph.nodes, edges: normal, selfLoops,
    orderChains, physicalNets, options }));
  const ordering = reference({ nodes: graph.nodes.map(({ displayName, nodeSpacing, ...node }) => node),
    edges: normal, selfLoops, physicalNets, options });
  assert.equal(withStructuralOrdering(graph).orderingDigest, ordering);
  const other = createCanonicalGraph({ ...input, nodes: nodes.toReversed().map(n =>
    ({ ...n, displayName: 'changed', nodeSpacing: { vertical: 8 } })), edges: edges.toReversed() });
  assert.notEqual(other.inputDigest, graph.inputDigest);
  assert.equal(withStructuralOrdering(other).orderingDigest, ordering);
  const { digest, ...profile } = normalizeAnchorProfile(input, names.map(nodeId => ({ nodeId, membershipKey: suffix })));
  assert.equal(digest, reference(profile));
});
