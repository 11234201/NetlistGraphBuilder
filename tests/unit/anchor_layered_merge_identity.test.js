import assert from 'node:assert/strict';
import test from 'node:test';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';
import { orientGraph } from '../../src/layout/anchor_layered/p1_orientation.js';
import { assignLayers } from '../../src/layout/anchor_layered/p2_layering.js';
import { buildProperGraph } from '../../src/layout/anchor_layered/proper_graph.js';
import { mergeHyperedgeDummies } from '../../src/layout/anchor_layered/hyperedge_merge.js';
import { validateMergeInput, validateProperGraph } from '../../src/layout/anchor_layered/validate_proper.js';
import { preparePortGeometry } from '../../src/layout/anchor_layered/port_geometry.js';
import { prepareSelfLoops } from '../../src/layout/anchor_layered/self_loops.js';
import { placeNodes } from '../../src/layout/anchor_layered/p4_placement.js';
import { routeEdges } from '../../src/layout/anchor_layered/p5_routing.js';
import { restoreLogicalEdges } from '../../src/layout/anchor_layered/restore_edges.js';
import { validateRoutes } from '../../src/layout/anchor_layered/validate_routes.js';

const split = input => buildProperGraph(assignLayers(orientGraph(createCanonicalGraph(input))));
const node = (graph, id) => graph.nodes.find(entry => entry.id === id);
const portIds = dummy => dummy.ports.map(port => port.id);

function parallel(edges, minimumLength = 2) {
  const end = (id, side) => ({ id, width: 40, height: 40,
    ports: [0, 1, 2].map(i => ({ id: id + i, side, x: side === 'EAST' ? 40 : 0, y: 10 * (i + 1) })) });
  return { nodes: [end('s', 'EAST'), end('t', 'WEST')],
    edges: edges.map(([id, sourcePortId, targetPortId, physicalNetId = 'net']) =>
      ({ id, sourcePortId, targetPortId, physicalNetId, minimumLength })) };
}

test('merge without candidates assigns every order and still validates previously submitted arrays', () => {
  const input = structuredClone(split(parallel([['a', 's0', 't0'], ['b', 's0', 't1', 'other']])));
  assert.ok(input.nodes.every(entry => entry.order === undefined));
  input.layers[1].nodeIds.reverse();
  const before = structuredClone(input);
  const result = mergeHyperedgeDummies(input);
  assert.deepEqual(input, before);
  assert.deepEqual(result, { ...before, phase: 'hyperedge_merge', phaseData: { mergedDummyCount: 0 },
    mergeEquivalences: [], nodes: before.nodes.map(entry => ({ ...entry,
      order: before.layers[entry.layer].nodeIds.indexOf(entry.id) })) });
  assert.throws(() => mergeHyperedgeDummies(input, { signal: AbortSignal.abort() }), { name: 'AbortError' });

  const segment = input.edges[0];
  segment.targetNodeId = 't';
  assert.throws(() => mergeHyperedgeDummies(input), {
    code: 'invalid-endpoint', diagnostic: { phase: 'proper', invariant: 'invalid-endpoint',
      entityIds: [segment.id], detail: '' }
  });
});

test('merge slots cover every ordinal even if a live port ID overwrites an earlier slot', () => {
  let reads = 0;
  const graph = { nodes: [{ id: 's', layer: 0, ports: [
    { id: 'a', nodeId: 's' }, { get id() { return ++reads === 1 ? 'b' : 'a'; }, nodeId: 's' },
    { id: 'c', nodeId: 's' }
  ] }], edges: [], logicalEdges: [], layers: [{ index: 0, nodeIds: ['s'] }], chains: [] };
  const slots = validateMergeInput(graph);
  assert.equal(slots.portCount, 3);
  assert.equal(slots.portSlot('c'), 2);
  assert.throws(() => slots.portSlot('b'), { code: 'invalid-port' });
});

test('lineage holes inhibit merging but explicit unknown IDs still fail', () => {
  const input = split(parallel([['a', 's0', 't0'], ['b', 's0', 't1']]));
  const [a] = input.layers[1].nodeIds;
  for (const lineage of [[, 'a'], ['a', ,]]) {
    const copy = structuredClone(input);
    node(copy, a).lineage = lineage;
    const result = mergeHyperedgeDummies(copy);
    assert.deepEqual(result.mergeEquivalences, []);
    assert.deepEqual(node(result, a).lineage, ['a']);
  }
  const copy = structuredClone(input);
  node(copy, a).lineage.push('unknown');
  assert.throws(() => mergeHyperedgeDummies(copy), TypeError);
});

test('a foreign logical edge anywhere in the dummy lineage prevents absorption', () => {
  const input = split(parallel([['a', 's0', 't0'], ['b', 's0', 't1'], ['c', 's0', 't2', 'other']]));
  const [a, b, c] = input.layers[1].nodeIds;
  const merged = mergeHyperedgeDummies(input);
  assert.deepEqual(merged.layers[1].nodeIds, [a, c]);
  assert.equal(node(merged, c).order, 1);
  assert.equal(node(merged, a).longEdgeSourcePortId, 's0');
  assert.equal(node(merged, a).longEdgeTargetPortId, null);
  for (const id of [a, b]) {
    const mixed = structuredClone(input);
    const dummy = node(mixed, id);
    dummy.lineage.push('c', dummy.lineage[0]);
    validateProperGraph(mixed);
    const result = mergeHyperedgeDummies(mixed);
    assert.deepEqual(result.mergeEquivalences, []);
    assert.deepEqual(result.chains, input.chains);
    assert.deepEqual(result.edges, input.edges);
    const expected = [id === a ? 'a' : 'b', 'c'];
    assert.deepEqual(node(result, id).lineage, expected);
    for (const port of node(result, id).ports) assert.deepEqual(port.lineage, expected);
  }
});

test('a third chain connects distinct ports across layers even with colliding long ID suffixes', () => {
  const ids = ['a', 'b', 'c'].map(prefix => prefix + 'x'.repeat(16384));
  const branches = [[ids[0], 's0', 't0'], [ids[1], 's1', 't1']];
  const disconnected = split(parallel(branches, 3));
  assert.deepEqual(mergeHyperedgeDummies(disconnected).mergeEquivalences, []);

  // Only c links s0 to t1. Both of its dummy port pairs must conduct.
  const input = parallel([...branches, [ids[2], 's0', 't1']], 3);
  const graph = split(input);
  const merged = mergeHyperedgeDummies(graph);
  const permuted = { nodes: input.nodes.toReversed().map(entry => ({ ...entry,
    ports: entry.ports.toReversed() })), edges: input.edges.toReversed() };
  assert.deepEqual(mergeHyperedgeDummies(split(permuted)), merged);
  assert.equal(merged.phaseData.mergedDummyCount, 4);
  const expected = [];
  for (const layer of [1, 2]) {
    const [a, b, c] = graph.layers[layer].nodeIds.map(id => node(graph, id));
    assert.deepEqual(merged.layers[layer].nodeIds, [a.id]);
    assert.deepEqual(node(merged, a.id), { ...a, order: 0, lineage: ids,
      longEdgeSourcePortId: null, longEdgeTargetPortId: null,
      ports: a.ports.map(port => ({ ...port, lineage: ids })) });
    for (const consumed of [b, c]) expected.push({ consumedNodeId: consumed.id, producedNodeId: a.id,
      logicalEdgeIds: consumed.lineage, consumedPortIds: portIds(consumed), producedPortIds: portIds(a) });
  }
  assert.deepEqual(merged.mergeEquivalences, expected);
  const [first, second] = graph.chains[0].dummyNodeIds.map(id => node(graph, id));
  assert.deepEqual(merged.chains, graph.chains.map(chain => ({ ...chain, dummyNodeIds: [first.id, second.id] })));
  for (const edge of input.edges) {
    const segments = merged.edges.filter(segment => segment.logicalEdgeId === edge.id);
    assert.deepEqual(segments.map(segment => [segment.sourceNodeId, segment.sourcePortId,
      segment.targetNodeId, segment.targetPortId]), [
      ['s', edge.sourcePortId, first.id, first.ports[0].id],
      [first.id, first.ports[1].id, second.id, second.ports[0].id],
      [second.id, second.ports[1].id, 't', edge.targetPortId]
    ]);
  }
  assert.deepEqual(mergeHyperedgeDummies(merged), { ...merged,
    phaseData: { mergedDummyCount: 0 }, mergeEquivalences: [] });
  const placed = placeNodes(prepareSelfLoops(preparePortGeometry(merged)));
  const restored = validateRoutes(restoreLogicalEdges(routeEdges(placed)));
  assert.deepEqual(restored.nodes.map(entry => entry.id), ['s', 't']);
  const endpoints = edge => [edge.id, edge.physicalNetId, edge.sourcePortId, edge.targetPortId];
  assert.deepEqual(restored.edges.map(endpoints), input.edges.map(endpoints));
});
