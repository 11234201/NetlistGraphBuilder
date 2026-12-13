import assert from 'node:assert/strict';
import test from 'node:test';
import { connectedComponents } from '../../src/layout/anchor_layered/components.js';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';
import { optimizeRanks } from '../../src/layout/anchor_layered/network_simplex.js';
import { orientGraph } from '../../src/layout/anchor_layered/p1_orientation.js';
import { assignLayers } from '../../src/layout/anchor_layered/p2_layering.js';
import { compareIds } from '../../src/layout/anchor_layered/protocol.js';

const node = id => ({ id });
const edge = (sourceNodeId, targetNodeId) => ({ sourceNodeId, targetNodeId });

// Previous breadth-first traversal, independent of the compact index.
function reference(nodes, edges) {
  const adjacent = new Map(nodes.map(({ id }) => [id, []]));
  for (const { sourceNodeId, targetNodeId } of edges) {
    adjacent.get(sourceNodeId).push(targetNodeId);
    adjacent.get(targetNodeId).push(sourceNodeId);
  }
  const visited = new Set(), groups = [];
  for (const { id } of nodes) {
    if (visited.has(id)) continue;
    const queue = [id];
    visited.add(id);
    for (let i = 0; i < queue.length; i++) {
      for (const next of adjacent.get(queue[i])) if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
    groups.push(queue.sort(compareIds));
  }
  return groups.sort((a, b) => b.length - a.length || compareIds(a[0], b[0]));
}

test('component ordinals preserve raw input semantics without exposing union roots', () => {
  assert.deepEqual(connectedComponents([], []), []);
  const ids = ['z', 'n2', 'n10', '__proto__', '路径', '😀', 'a', 'b', 'c', 'a'];
  const nodes = Object.freeze(ids.map(id => Object.freeze(node(id))));
  const edges = Object.freeze([edge('z', 'z'), edge('n2', 'n10'), edge('n10', 'n2'),
    edge('路径', '__proto__'), edge('c', 'a'), edge('b', 'c'), edge('b', 'c')].map(Object.freeze));
  const expected = reference(nodes, edges);
  assert.deepEqual(connectedComponents(nodes, edges), expected);
  assert.deepEqual(connectedComponents(nodes.toReversed(), edges.toReversed()), expected);
  assert.deepEqual(connectedComponents(nodes, []), reference(nodes, []));
  assert.deepEqual(connectedComponents([node('only')], []), [['only']]);
  for (const bad of [edge('missing', 'a'), edge('a', 'missing'), edge('absent', 'absent')]) {
    assert.throws(() => connectedComponents(nodes, [bad]), TypeError);
  }
});

test('connected components match breadth-first traversal across permutations and edge multiplicity', () => {
  let state = 0xcafe;
  const random = n => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) % n);
  for (let trial = 0; trial < 80; trial++) {
    const nodes = Array.from({ length: 1 + random(100) }, (_, i) => node('node/' + i));
    const pick = () => nodes[random(nodes.length)].id;
    const edges = Array.from({ length: random(3 * nodes.length) }, () => edge(pick(), pick()));
    const expected = reference(nodes, edges);
    for (let i = nodes.length - 1; i > 0; i--) {
      const j = random(i + 1);
      [nodes[i], nodes[j]] = [nodes[j], nodes[i]];
    }
    assert.deepEqual(connectedComponents(nodes, edges.toReversed()), expected);
    assert.deepEqual(connectedComponents(nodes.sort((a, b) => compareIds(a.id, b.id)), edges), expected);
  }
});

test('large single, equal-size and isolated components retain stable member and component order', () => {
  const nodes = Array.from({ length: 32768 }, (_, i) => node(String(i).padStart(5, '0')));
  const chain = nodes.slice(1).map(({ id }, i) => edge(id, nodes[i].id));
  const pairs = chain.filter((_, i) => i % 2 === 0);
  for (const edges of [chain, pairs, []]) {
    const expected = reference(nodes, edges);
    assert.deepEqual(connectedComponents(nodes, edges), expected);
    assert.deepEqual(connectedComponents(nodes.toReversed(), edges.toReversed()), expected);
  }
});

test('P2 retains component evidence, previous layer profiles and ranks in breadth-first order', () => {
  const nodes = ['z', 'a', 'd', 'c', 'e', 'b', 'f', 'y', 'x', 'g', 'h'].map(id => ({
    id, width: 40, height: 30, ports: [
      { id: id + '/in', side: 'WEST', x: 0, y: 15 },
      { id: id + '/out', side: 'EAST', x: 40, y: 15 }
    ]
  }));
  const edges = ['de', 'ef', 'df', 'xy', 'ab', 'bc', 'ac', 'gh', 'zz'].map(([a, b], index) => ({
    id: 'edge/' + index, physicalNetId: 'net/' + index, sourcePortId: a + '/out', targetPortId: b + '/in',
    minimumLength: index === 2 ? 4 : 1
  }));
  const graph = orientGraph(createCanonicalGraph({ nodes, edges }));
  const expected = [], ranks = new Map(), profile = [];
  for (const ids of reference(graph.nodes, graph.edges)) {
    const members = new Set(ids);
    const local = graph.edges.filter(item => members.has(item.sourceNodeId));
    const result = optimizeRanks(ids, local, graph.options, profile);
    expected.push(result.evidence);
    for (const [id, rank] of result.ranks) {
      ranks.set(id, rank);
      profile[rank] = (profile[rank] ?? 0) + 1;
    }
  }
  for (const input of [graph, { ...graph, nodes: graph.nodes.toReversed(), edges: graph.edges.toReversed() }]) {
    const result = assignLayers(input);
    assert.deepEqual(result.phaseData.components, expected);
    assert.deepEqual(result.nodes.map(n => n.layer), input.nodes.map(n => ranks.get(n.id)));
  }
});
