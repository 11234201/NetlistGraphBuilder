import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { withStructuralOrdering } from '../../src/layout/anchor_layered/anchor_profile.js';
import { componentInputs, componentView } from '../../src/layout/anchor_layered/component_views.js';
import { connectedComponents } from '../../src/layout/anchor_layered/components.js';
import { layoutGraph } from '../../src/layout/anchor_layered/anchor.js';
import { createInputDigest } from '../../src/layout/anchor_layered/input_digest.js';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';

const reference = text => 'sha256:' + createHash('sha256').update(text, 'utf8').digest('hex');

test('compression preserves signed-word boundaries in the message, padding and repeated block updates', () => {
  // Start every 32-bit word with a high bit, then shift the pattern through
  // all byte positions. Split supplementary scalars and cross the I/O buffer.
  for (const prefix of ['', 'a', 'ab', 'abc']) {
    const body = '😀层!\u0080\u07ff'.repeat(1024);
    for (const tail of [0, 55, 56, 63]) {
      const text = prefix + body + 'z'.repeat(tail);
      const stream = createInputDigest();
      for (let i = 0; i < text.length; i += 127) stream.update(text.slice(i, i + 127));
      assert.equal(stream.bytes, Buffer.byteLength(text));
      assert.equal(stream.digest(), reference(text));
      assert.equal(stream.bytes, Buffer.byteLength(text));
    }
  }
});

function circuit() {
  const names = ['出"口', 'input', '分量\ud800', '反馈😀'];
  const nodes = names.map((id, i) => ({
    id, width: 42, height: 24, displayName: 'label-' + id, nodeSpacing: { vertical: i },
    ports: [{ id: id + '/out', side: 'EAST', x: 42, y: 8 },
      { id: id + '/in', side: 'WEST', x: 0, y: 12 }]
  }));
  const edges = [[0, 1], [1, 1], [2, 3], [3, 3]].map(([from, to], i) => ({
    id: '边-' + i, physicalNetId: '共有/网',
    sourcePortId: names[from] + '/out', targetPortId: names[to] + '/in'
  }));
  return { nodes, edges, orderChains: [[names[0], names[2], names[1], names[3]]] };
}

function check(graph) {
  const { contractVersion, nodes, edges, selfLoops, orderChains, physicalNets, options } = graph;
  const full = { contractVersion, nodes, edges, selfLoops, orderChains, physicalNets, options };
  assert.equal(graph.inputDigest, reference(JSON.stringify(full)));
  const structural = { nodes: nodes.map(({ displayName, nodeSpacing, ...node }) => node),
    edges, selfLoops, physicalNets, options };
  const ordered = withStructuralOrdering(graph);
  assert.equal(ordered.orderingDigest, reference(JSON.stringify(structural)));
  assert.equal(ordered.nodes, nodes);
  assert.equal(ordered.edges, edges);
  assert.ok(Object.isFrozen(ordered));
  return ordered.orderingDigest;
}

test('global and component identities match independent JSON bytes for shared nets, order chains and self loops', () => {
  const input = circuit(), before = structuredClone(input);
  const canonical = createCanonicalGraph(input);
  const original = check(canonical);
  const parts = componentInputs(canonical, connectedComponents(canonical.nodes, canonical.edges));
  assert.equal(parts.length, 2);
  for (const group of parts) {
    const local = componentView(group, canonical);
    assert.equal(local.selfLoops.length, 1);
    assert.equal(local.orderChains[0].length, 2);
    check(local);
  }
  const changed = createCanonicalGraph({ ...input, edges: input.edges.toReversed(),
    nodes: input.nodes.toReversed().map(node => ({ ...node, displayName: 'changed', nodeSpacing: { vertical: 90 } })) });
  assert.notEqual(changed.inputDigest, canonical.inputDigest);
  assert.equal(check(changed), original);
  assert.deepEqual(input, before);
});

test('a failed digest update leaves the pending UTF-16 scalar intact and a second stream independent', () => {
  const stream = createInputDigest().update('\ud83d');
  assert.throws(() => stream.update(13), TypeError);
  const other = createInputDigest().update('\ud83d');
  assert.equal(other.digest(), reference('\ud83d'));
  assert.equal(stream.update('\ude00').digest(), reference('😀'));
  assert.throws(() => stream.update('x'), /finalized/);
});

test('the observed P3 seed uses the structural bytes and cancellation leaves the snapshot intact', async () => {
  const { nodes, edges } = circuit();
  const input = { nodes: nodes.slice(0, 2), edges: edges.slice(0, 1) };
  const policy = { randomSeed: 17 };
  const expected = check(createCanonicalGraph(input, policy));
  const controller = new AbortController();
  let first, key;
  await assert.rejects(layoutGraph(input, { policy, signal: controller.signal, onPhase(graph) {
    if (graph.phase === 'p0') first = graph;
    if (graph.phase === 'p3') {
      key = graph.phaseData.perturbationKey;
      controller.abort();
    }
  } }), { name: 'AbortError' });
  assert.equal(first.orderingDigest, expected);
  assert.ok(Object.isFrozen(first));
  assert.equal(key, expected + ':' + policy.randomSeed);
});
