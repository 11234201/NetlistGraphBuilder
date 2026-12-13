import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';
import { orientGraph } from '../../src/layout/anchor_layered/p1_orientation.js';
import { assignLayers } from '../../src/layout/anchor_layered/p2_layering.js';
import { buildProperGraph } from '../../src/layout/anchor_layered/proper_graph.js';
import { orderLayers } from '../../src/layout/anchor_layered/p3_ordering.js';
import { selectOrderGroupCandidate } from '../../src/layout/anchor_layered/order_group_candidates.js';
import { freezeRecord } from '../../src/layout/anchor_layered/protocol.js';
import { orderLayers as referenceOrder } from '../reference/elk_native/p3_before_h08_performance.js';

// All sources share one terminal, so every permutation has the same score.
function fixture(ids) {
  const nodes = ids.map((id, i) => ({ id, width: 20, height: 20,
    ports: [{ id: 'out' + i, side: 'EAST', x: 20, y: 10 }] }));
  nodes.push({ id: 'sink', width: 20, height: 20, ports: [{ id: 'in', side: 'WEST', x: 0, y: 10 }] });
  const edges = ids.map((_, i) => ({ id: 'e' + i, sourcePortId: 'out' + i, targetPortId: 'in', physicalNetId: 'shared' }));
  const graph = buildProperGraph(assignLayers(orientGraph(createCanonicalGraph({ nodes, edges }, { randomSeed: 0 }))));
  const positions = new Map(ids.map((id, index) => [id, index]));
  return freezeRecord({ ...graph, phase: 'p3', phaseData: { crossings: 0 },
    nodes: graph.nodes.map(node => ({ ...node, order: positions.get(node.id) ?? 0 })),
    layers: [{ index: 0, nodeIds: ids }, { index: 1, nodeIds: ['sink'] }] });
}

const groups = graph => graph.layers[0].nodeIds.map((nodeId, i) => ({ nodeId, membershipKey: 'group' + i }));
function alternative(graph, ids = graph.layers[0].nodeIds.toReversed()) {
  const copy = structuredClone(graph);
  copy.layers[0].nodeIds = ids;
  copy.nodes.reverse();
  for (const node of copy.nodes) node.order = copy.layers[node.layer].nodeIds.indexOf(node.id);
  return { policy: 'unit-sweep', graph: copy };
}

test('ordinary and grouped P3 ties follow the old escaped UTF-16 layer JSON order', () => {
  const prefix = 'x'.repeat(8191) + '😀' + '中'.repeat(9000);
  for (const ids of [['a"', 'a+'], ['a\\', 'a!'], ['a\n', 'a0'], ['a ', 'a'], ['😀', '\ue000'],
    ['\ud800', '0'], [prefix + '"', prefix + '+'], [prefix + 'z', prefix + 'z\u0000']]) {
    const graph = fixture(ids), original = structuredClone(graph);
    const options = { orderingDigest: '00000002' };
    const expected = referenceOrder(graph, options);
    assert.deepEqual(orderLayers(graph, options), expected);
    assert.deepEqual(orderLayers(graph, { ...options, observe: false }).layers, expected.layers);
    const first = expected.phaseData.events.find(event => event.event === 'candidate');
    assert.deepEqual(first.layers[0], ids.toReversed());
    assert.equal(first.crossings, 0);

    const extra = alternative(graph);
    const wins = JSON.stringify(extra.graph.layers) < JSON.stringify(graph.layers);
    const selected = selectOrderGroupCandidate(graph, groups(graph), { extraCandidates: [extra] });
    const report = selected.phaseData.researchCohesion;
    assert.deepEqual(selected.layers, wins ? extra.graph.layers : graph.layers);
    assert.equal(report.policy, wins ? extra.policy : 'original');
    assert.deepEqual(report.scoreTuple, [0, 0, 0]);
    assert.deepEqual(report.candidates.map(item => item.policy), ['original', 'band-first', 'band-center', 'unit-sweep']);
    assert.ok(report.candidates.every(item => item.admissible && item.crossings === 0));
    assert.deepEqual(graph, original);
  }
});

test('group tie scoring preserves nonmonotone-chain rejection and the fixed extra candidate budget', () => {
  const graph = freezeRecord({ ...fixture(['z', 'a', 'b']), orderChains: [['z', 'a', 'b']] });
  const extra = alternative(graph, ['a', 'z', 'b']);
  const selected = selectOrderGroupCandidate(graph, groups(graph), { extraCandidates: [extra] });
  assert.equal(selected.phaseData.researchCohesion.policy, 'original');
  assert.equal(selected.phaseData.researchCohesion.candidates.at(-1).valid, false);
  assert.throws(() => selectOrderGroupCandidate(graph, groups(graph), { extraCandidates: [extra, extra] }),
    /fixed candidate budget exceeded/);
});

function rejection(detail) {
  return error => error.code === 'invalid-order-group' && error.diagnostic.phase === 'p3'
    && error.diagnostic.detail === detail;
}

test('streamed group validation still checks topology, digest, measured fields and nested port order', () => {
  const graph = fixture(['a', 'b']);
  for (const [edit, detail] of [
    [copy => { copy.edges[0].weight++; }, 'candidate changed topology'],
    [copy => { copy.edges.reverse(); }, 'candidate changed topology'],
    [copy => { copy.inputDigest = 'wrong'; }, 'invalid group state'],
    [copy => { copy.nodes[0].width++; }, 'candidate changed measured node or ports'],
    [copy => { copy.nodes[0].ports[0].order++; }, 'candidate changed measured node or ports']
  ]) {
    const extra = alternative(graph);
    edit(extra.graph);
    assert.throws(() => selectOrderGroupCandidate(graph, groups(graph), { extraCandidates: [extra] }), rejection(detail));
  }
  assert.throws(() => selectOrderGroupCandidate({ ...graph }, groups(graph)), rejection('P3 boundary must be immutable'));
  const withGetter = Object.freeze({ ...graph, get detail() { throw new Error('premature read'); } });
  const extra = alternative(graph);
  extra.graph.edges.reverse();
  assert.throws(() => selectOrderGroupCandidate(withGetter, groups(graph), { extraCandidates: [extra] }),
    rejection('candidate changed topology'));
});

test('shared frozen ports take the same decision as independent records and preserve serialized key order', () => {
  const graph = fixture(['a"', 'a+']);
  const clone = alternative(graph);
  const expected = selectOrderGroupCandidate(graph, groups(graph), { extraCandidates: [clone] });
  const shared = { ...graph, layers: clone.graph.layers, nodes: graph.nodes.map(node => ({
    ...node, order: clone.graph.layers[node.layer].nodeIds.indexOf(node.id)
  })).toReversed() };
  const selected = selectOrderGroupCandidate(graph, groups(graph),
    { extraCandidates: [{ policy: clone.policy, graph: shared }] });
  assert.deepEqual(selected, expected);
  const changed = alternative(graph);
  const { id, ...other } = changed.graph.nodes[0];
  changed.graph.nodes[0] = { ...other, id };
  assert.throws(() => selectOrderGroupCandidate(graph, groups(graph), { extraCandidates: [changed] }),
    rejection('candidate changed measured node or ports'));
});

test('the group input guard detects changes through shallow freezes and enumerable accessors', () => {
  for (const accessor of [false, true]) {
    const graph = structuredClone(fixture(['a', 'b']));
    let revision = 0;
    if (accessor) Object.defineProperty(graph, 'revision', { enumerable: true, get: () => revision });
    Object.freeze(graph);
    const entries = groups(graph), original = entries[0];
    entries[0] = { ...original, get nodeId() {
      if (accessor) revision = 1;
      else graph.nodes[0].ports[0].order = 99;
      return original.nodeId;
    } };
    assert.throws(() => selectOrderGroupCandidate(graph, entries), rejection('invalid group state'));
  }
  const shallow = Object.freeze(structuredClone(fixture(['a', 'b'])));
  const before = structuredClone(shallow);
  selectOrderGroupCandidate(shallow, groups(shallow));
  assert.deepEqual(shallow, before);
});
