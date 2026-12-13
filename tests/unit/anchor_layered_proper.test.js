import assert from 'node:assert/strict';
import test from 'node:test';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';
import { orientGraph } from '../../src/layout/anchor_layered/p1_orientation.js';
import { assignLayers } from '../../src/layout/anchor_layered/p2_layering.js';
import { buildProperGraph } from '../../src/layout/anchor_layered/proper_graph.js';
import { mergeHyperedgeDummies } from '../../src/layout/anchor_layered/hyperedge_merge.js';
import { validateProperGraph } from '../../src/layout/anchor_layered/validate_proper.js';
import { loadPhaseOracles, inputFromSnapshot } from '../helpers/elk_phase_inputs.js';

const corpus = await loadPhaseOracles();
const run = (input, options) => buildProperGraph(assignLayers(orientGraph(createCanonicalGraph(input))), options);
const sorted = (values) => values.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

// Compare allocator-independent dummy/port/edge topology, including thickness and same-layer helpers.
function signature(nodes, edges, upstream = false) {
  const nodeKeys = new Map(nodes.map((node) => [node.id, node.kind === 'long_edge'
    ? JSON.stringify([node.lineage, node.layer, upstream ? node.box.height : node.height]) : node.id]));
  const ports = new Map(nodes.flatMap((node) => node.ports.map((port) => [port.id, node.kind === 'long_edge'
    ? `${nodeKeys.get(node.id)}:${port.side}` : port.id])));
  return {
    dummies: sorted(nodes.filter((node) => node.kind === 'long_edge').map((node) => ({
      key: nodeKeys.get(node.id), width: upstream ? node.box.width : node.width,
      ports: sorted(node.ports.map((port) => ({ side: port.side,
        x: upstream ? port.box.x : port.x, y: upstream ? port.box.y : port.y }))) }))),
    edges: sorted(edges.map((edge) => ({ logical: edge.logicalEdgeId, net: edge.physicalNetId,
      source: ports.get(edge.sourcePortId), target: ports.get(edge.targetPortId), reversed: edge.reversed })))
  };
}

test('elk_native proper split and inverted ports match six pinned processor graphs', () => {
  for (const oracle of corpus) for (const invertedPorts of [false, true]) {
    const upstream = oracle.snapshots.find((snapshot) => invertedPorts
      ? snapshot.processor.className?.endsWith('InvertedPortProcessor') : snapshot.boundary === 'long_edge_split');
    const result = run(inputFromSnapshot(oracle.snapshots[0]), { invertedPorts });
    assert.deepEqual(signature(result.nodes, result.edges), signature(
      upstream.components.flatMap((component) => component.nodes),
      upstream.components.flatMap((component) => component.edges), true), oracle.fixture.caseId);
    validateProperGraph(result);
  }
});

test('elk_native proper graph is immutable, permutation-stable and original ports stay unchanged', () => {
  for (const oracle of corpus) {
    const input = inputFromSnapshot(oracle.snapshots[0]), before = structuredClone(input);
    const result = run(input);
    assert.deepEqual(input, before);
    assert.ok(Object.isFrozen(result.chains[0].segmentIds));
    assert.deepEqual(run({ nodes: [...input.nodes].reverse().map((node) => ({ ...node,
      ports: [...node.ports].reverse() })), edges: [...input.edges].reverse() }), result);
    for (const node of result.nodes.filter((node) => node.kind === 'normal')) {
      assert.deepEqual(node.ports, createCanonicalGraph(input).nodes.find((entry) => entry.id === node.id).ports);
    }
  }
});

test('elk_native proper validation rejects broken topology and physical lineage', () => {
  const result = run(inputFromSnapshot(corpus[0].snapshots[0]));
  const broken = structuredClone(result);
  broken.edges[0].physicalNetId = 'foreign-net';
  assert.throws(() => validateProperGraph(broken), /broken-lineage/);
  const missing = structuredClone(result);
  missing.chains.pop();
  assert.throws(() => validateProperGraph(missing), /uncovered-lineage/);
  const span = structuredClone(result);
  span.nodes.find((node) => node.kind === 'long_edge' && node.dummyRole === 'span').layer += 1;
  assert.throws(() => validateProperGraph(span), /invalid-layer-member/);
});

test('proper topology checks every submission, including repeated IDs at slot zero', () => {
  const graph = Object.freeze(structuredClone(run(inputFromSnapshot(corpus[0].snapshots[0]))));
  assert.equal(validateProperGraph(graph), graph);
  const rejected = (invariant, id) => assert.throws(() => validateProperGraph(graph), {
    name: 'AnchorLayeredPhaseError', code: invariant,
    diagnostic: { phase: 'proper', invariant, entityIds: [id], detail: '' }
  });
  const first = graph.nodes[0], layer = graph.layers[first.layer];
  layer.nodeIds.push(first.id);
  rejected('invalid-layer-member', first.id);
  layer.nodeIds.pop();
  graph.logicalEdges.push(graph.logicalEdges[0]);
  rejected('duplicate-logical-edge', graph.logicalEdges[0].id);
  graph.logicalEdges.pop();
  graph.chains.push(graph.chains[0]);
  rejected('invalid-chain', graph.chains[0].logicalEdgeId);
  graph.chains.pop();
  const segment = graph.edges[0], source = segment.sourceNodeId;
  segment.sourceNodeId = 'foreign-node';
  rejected('invalid-endpoint', segment.id);
  segment.sourceNodeId = source;
  assert.equal(validateProperGraph(graph), graph);
});

test('elk_native proper graph carries edge thickness into intermediate port anchors', () => {
  const input = inputFromSnapshot(corpus.find((oracle) => oracle.fixture.caseId === 'reconvergent_long_edge').snapshots[0]);
  for (const edge of input.edges) edge.thickness = 3;
  const result = run(input);
  for (const dummy of result.nodes.filter((node) => node.kind === 'long_edge')) {
    assert.equal(dummy.height, 3);
    assert.ok(dummy.ports.every((port) => port.y === 1));
  }
  input.edges[0].thickness = -1;
  assert.throws(() => run(input), /invalid-edge-policy/);
});

// Each two-layer branch contributes a span at layer 1. A one-layer branch
// instead has an inverted terminal there. They share the opposite endpoint.
function branches(role, lengths, bothEnds = false) {
  const sharedSource = role === 'target_inverted';
  const port = (id, east) => ({ id, side: east ? 'EAST' : 'WEST', x: east ? 40 : 0, y: 10 });
  const node = (id, east) => ({ id, width: 40, height: 20, ports: [port(id + ':p', east)] });
  const nodes = [node('shared', bothEnds ? !sharedSource : sharedSource)];
  const edges = lengths.map((minimumLength, i) => {
    const leaf = 'leaf' + i;
    nodes.push(node(leaf, minimumLength === 1 ? sharedSource : !sharedSource));
    return { id: 'e' + i, physicalNetId: 'fan', minimumLength,
      sourcePortId: (sharedSource ? 'shared' : leaf) + ':p', targetPortId: (sharedSource ? leaf : 'shared') + ':p' };
  });
  return { nodes, edges };
}

function middle(graph) {
  return graph.nodes.filter(node => node.kind === 'long_edge' && node.layer === 1);
}

for (const role of ['source_inverted', 'target_inverted']) {
  test(`a preceding span must not consume the last ${role} owner`, () => {
    const input = branches(role, [2, 1]);
    const proper = run(input);
    assert.deepEqual(middle(proper).map(node => node.dummyRole), ['span', role]);
    const merged = mergeHyperedgeDummies(proper);
    assert.deepEqual(merged.mergeEquivalences, []);
    assert.deepEqual(merged.chains, proper.chains);
    assert.deepEqual(merged.edges, proper.edges);
    const reversed = { nodes: input.nodes.toReversed(), edges: input.edges.toReversed() };
    assert.deepEqual(mergeHyperedgeDummies(run(reversed)), merged);

    const broken = structuredClone(merged);
    middle(broken)[1].dummyRole = 'span';
    const segment = broken.edges.find(edge => edge.segmentKind === 'inverted_port');
    assert.throws(() => validateProperGraph(broken), {
      code: 'unowned-in-layer-segment',
      diagnostic: { phase: 'proper', invariant: 'unowned-in-layer-segment', entityIds: [segment.id], detail: '' }
    });
  });

  test(`a preceding ${role} still absorbs a compatible span`, () => {
    const proper = run(branches(role, [1, 2]));
    const [owner, span] = middle(proper);
    const merged = mergeHyperedgeDummies(proper);
    assert.deepEqual(merged.mergeEquivalences, [{ consumedNodeId: span.id, producedNodeId: owner.id,
      logicalEdgeIds: ['e1'], consumedPortIds: span.ports.map(port => port.id),
      producedPortIds: owner.ports.map(port => port.id) }]);
    assert.equal(middle(merged)[0].dummyRole, role);
    assert.deepEqual(merged.chains.map(chain => chain.dummyNodeIds), [[owner.id], [owner.id]]);
  });

  test(`double inversion keeps legal consecutive merges after protecting the ${role} owner`, () => {
    const multiple = run(branches(role, [2, 1, 1, 2], true));
    assert.throws(() => mergeHyperedgeDummies(multiple, { signal: AbortSignal.abort() }), { name: 'AbortError' });
    const result = mergeHyperedgeDummies(multiple);
    assert.deepEqual(middle(result).map(node => [node.dummyRole, node.lineage]),
      [['span', ['e0']], [role, ['e1', 'e2', 'e3']]]);
    assert.equal(result.phaseData.mergedDummyCount, 5);
    assert.deepEqual(result.nodes.find(node => node.kind === 'long_edge' && node.layer !== 1).lineage,
      ['e0', 'e1', 'e2', 'e3']);
    assert.equal(validateProperGraph(result), result);
  });
}

test('compatible roles still require both a common physical net and connected ports', () => {
  const input = branches('target_inverted', [1, 2]);
  input.edges[1].physicalNetId = 'other';
  assert.deepEqual(mergeHyperedgeDummies(run(input)).mergeEquivalences, []);
  input.edges[1].physicalNetId = 'fan';
  input.nodes[0].ports.push({ ...input.nodes[0].ports[0], id: 'independent' });
  input.edges[1].sourcePortId = 'independent';
  assert.deepEqual(mergeHyperedgeDummies(run(input)).mergeEquivalences, []);
});

test('a same-layer segment with two owners can lose one but not both to a span', () => {
  // Exercise the proper-graph boundary directly. Split the second branch's
  // middle dummy into two owners connected by a single same-layer segment.
  const graph = structuredClone(run(branches('target_inverted', [2, 2])));
  const [span, first] = middle(graph);
  first.dummyRole = 'target_inverted';
  first.height = 0;
  const second = { ...first, id: 'other-owner', dummyRole: 'source_inverted',
    ports: first.ports.map(port => ({ ...port, id: 'other:' + port.side, nodeId: 'other-owner' })) };
  graph.nodes.push(second);
  graph.layers[1].nodeIds.push(second.id);
  const chain = graph.chains.find(item => item.logicalEdgeId === 'e1');
  const tail = graph.edges.find(edge => edge.id === chain.segmentIds[1]);
  const bridge = { ...tail, id: 'bridge', targetNodeId: second.id, targetPortId: second.ports[0].id,
    minimumLength: 0, segmentKind: 'inverted_port' };
  Object.assign(tail, { sourceNodeId: second.id, sourcePortId: second.ports[1].id, segmentIndex: 2 });
  graph.edges.push(bridge);
  chain.segmentIds.splice(1, 0, bridge.id);
  chain.dummyNodeIds.push(second.id);
  validateProperGraph(graph);
  const before = structuredClone(graph);
  const result = mergeHyperedgeDummies(graph);
  assert.deepEqual(graph, before);
  assert.deepEqual(middle(result).map(node => node.id), [span.id, second.id]);
  assert.deepEqual(result.chains.find(item => item.logicalEdgeId === 'e1').dummyNodeIds, [span.id, second.id]);
  assert.equal(validateProperGraph(result), result);
});
