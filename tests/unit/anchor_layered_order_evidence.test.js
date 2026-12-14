import assert from 'node:assert/strict';
import test from 'node:test';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';
import { orientGraph } from '../../src/layout/anchor_layered/p1_orientation.js';
import { assignLayers } from '../../src/layout/anchor_layered/p2_layering.js';
import { buildProperGraph, buildLayoutProperGraph, isPrivateExpansion } from '../../src/layout/anchor_layered/proper_graph.js';
import { orderLayers } from '../../src/layout/anchor_layered/p3_ordering.js';
import { layoutGraph } from '../../src/layout/anchor_layered/anchor.js';
import { orderAnchorLayers, withStructuralOrdering, normalizeAnchorProfile } from '../../src/layout/anchor_layered/anchor_profile.js';
import { mergeHyperedgeDummies } from '../../src/layout/anchor_layered/hyperedge_merge.js';
import { canonicalFromSpec } from '../helpers/elk_quality_cases.js';

function fan() {
  const input = canonicalFromSpec({
    nodes: ['a', 'b', 'c', 'd'].map(id => ({ id, width: 40, height: 30 })),
    edges: ['b', 'c', 'd'].map(target => ({ id: target, source: 'a', target, physicalNet: 'n' }))
  });
  for (const edge of input.edges) edge.minimumLength = 4;
  return input;
}

const grouped = ['b', 'd'].map(nodeId => ({ nodeId, membershipKey: 'shared' }));

test('P3 keeps public port order records, including unobserved direct calls and replays', () => {
  const options = { observe: false }, input = fan();
  const ranked = assignLayers(orientGraph(withStructuralOrdering(createCanonicalGraph(input))), options);
  const proper = buildProperGraph(ranked, options), internal = buildLayoutProperGraph(ranked, options);
  assert.equal(isPrivateExpansion(proper), false);
  assert.equal(isPrivateExpansion(internal), true);
  assert.equal(isPrivateExpansion(structuredClone(internal)), false);
  const orders = internal.nodes.map(node => ({ nodeId: node.id, portIds: node.ports.map(port => port.id) }));
  for (const graph of [proper, structuredClone(internal)]) {
    assert.deepEqual(orderLayers(graph, options).phaseData.portOrders, orders);
  }
  assert.deepEqual(orderLayers(internal).phaseData.portOrders, orders);
  for (const groups of [[], grouped]) {
    const profile = normalizeAnchorProfile(input, groups);
    const reference = orderAnchorLayers(proper, options, profile);
    const result = orderAnchorLayers(internal, options, profile);
    assert.deepEqual(reference.phaseData.portOrders, orders);
    assert.equal(Object.hasOwn(result.phaseData, 'portOrders'), false);
    assert.deepEqual({ ...result, phaseData: { ...result.phaseData, portOrders: orders } }, reference);
    assert.deepEqual(mergeHyperedgeDummies(result), mergeHyperedgeDummies(reference));
    assert.deepEqual(orderAnchorLayers(internal, { observe: true }, profile).phaseData.portOrders, orders);
    assert.throws(() => orderAnchorLayers(internal, { ...options, signal: AbortSignal.abort() }, profile),
      { name: 'AbortError' });
    assert.deepEqual(orderAnchorLayers(internal, options, profile), result);
  }
});

test('layout keeps observed P3 evidence and identical group choices over private runs and permutations', async () => {
  for (const orderGroups of [[], grouped]) {
    const input = fan(), before = structuredClone(input), phases = [];
    const result = await layoutGraph(input, { orderGroups, onPhase(g) { if (g.phase === 'p3') phases.push(g); } });
    assert.equal(phases.length, 1);
    const [phase] = phases;
    const evidence = phase.phaseData.portOrders;
    assert.ok(Object.isFrozen(evidence) && Object.isFrozen(evidence[0].portIds));
    assert.deepEqual(evidence, phase.nodes.map(node => ({ nodeId: node.id, portIds: node.ports.map(port => port.id) })));
    assert.deepEqual(await layoutGraph(input, { orderGroups }), result);
    assert.deepEqual(await layoutGraph({ nodes: input.nodes.toReversed(), edges: input.edges.toReversed() },
      { orderGroups: orderGroups.toReversed() }), result);
    assert.deepEqual(input, before);
  }
});
