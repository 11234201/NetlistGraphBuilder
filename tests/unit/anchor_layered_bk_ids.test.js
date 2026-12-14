import assert from 'node:assert/strict';
import test from 'node:test';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';
import { orientGraph } from '../../src/layout/anchor_layered/p1_orientation.js';
import { assignLayers } from '../../src/layout/anchor_layered/p2_layering.js';
import { buildProperGraph } from '../../src/layout/anchor_layered/proper_graph.js';
import { buildNeighborhood, alignBlocks } from '../../src/layout/anchor_layered/bk_alignment.js';
import { compactBlocks } from '../../src/layout/anchor_layered/bk_compaction.js';
import { placeNodes } from '../../src/layout/anchor_layered/p4_placement.js';
import { IdMap } from '../../src/layout/anchor_layered/id_map.js';

// b and c differ inside the key but collide on the full suffix hint. d has
// the same length and a distinct suffix. a sits just below the threshold.
function key(name, long) {
  if (name[0] === 'a') return name.padStart(16_383, 'p');
  if (!long || name[0] === 'e') return name;
  if (name[0] === 'd') return name.padStart(16_384, 'p');
  return name.padStart(16_320, 'p') + 'x'.repeat(64);
}

function fixture({ longNodes = true, longPorts = true, chain = false } = {}) {
  const nodeId = name => key(name, longNodes);
  const portId = name => key(name, longPorts);
  const names = chain ? ['b', 'c', 'd'] : ['a', 'b', 'c', 'd', 'e'];
  const nodes = names.map(name => ({ id: nodeId(name), width: 40, height: 28, ports: [
    { id: portId(name + ':in'), side: 'WEST', x: 0, y: 14 },
    { id: portId(name + ':high'), side: 'WEST', x: 0, y: 22 },
    { id: portId(name + ':out'), side: 'EAST', x: 40, y: 14 }
  ] }));
  const pairs = chain ? ['bc', 'cd'] : ['ab', 'ac', 'bd', 'cd', 'de', 'ae'];
  const edges = pairs.map(id => ({
    id, physicalNetId: 'net-' + id[0], sourcePortId: portId(id[0] + ':out'),
    targetPortId: portId(id[1] + (!chain && ['cd', 'ae'].includes(id) ? ':high' : ':in'))
  }));
  const graph = buildProperGraph(assignLayers(orientGraph(createCanonicalGraph({ nodes, edges }))));
  if (chain) return graph;

  // Fix the P3 positions independently of storage order. The inner segment
  // of a->e crosses c->d, which must be marked in every permutation.
  const [first, second] = graph.chains.find(path => path.logicalEdgeId === 'ae').dummyNodeIds;
  const [a, b, c, d, e] = names.map(nodeId);
  const layers = [[a], [b, first, c], [d, second], [e]].map((nodeIds, index) => ({ index, nodeIds }));
  const records = new Map(graph.nodes.map(node => [node.id, node]));
  return { ...graph, layers, nodes: [e, c, a, second, d, first, b].map(id => {
    const node = records.get(id);
    return { ...node, order: layers[node.layer].nodeIds.indexOf(id) };
  }) };
}

test('BK promotes only the compact indexes with long IDs and keeps their insertion order', () => {
  for (const longNodes of [false, true]) for (const longPorts of [false, true]) {
    const graph = fixture({ longNodes, longPorts });
    const observed = buildNeighborhood(graph);
    const compact = buildNeighborhood(graph, { observe: false });
    for (const field of ['nodes', 'incident', 'byId', 'ports']) {
      const long = field === 'ports' ? longPorts : longNodes;
      assert.ok(observed[field] instanceof Map, field);
      assert.ok(compact[field] instanceof (long ? IdMap : Map), field);
      assert.deepEqual([...compact[field].keys()], [...observed[field].keys()], field);
    }
    for (const node of graph.nodes) {
      assert.equal(compact.nodes.get(node.id), node);
      assert.equal(compact.byId.get(node.id).node, node);
      for (const port of node.ports) assert.equal(compact.ports.get(port.id), port);
    }
    assert.deepEqual([...compact.incident], [...observed.incident]);
    assert.deepEqual(compact.incident.get(key('d', longNodes)).map(edge => edge.logicalEdgeId), ['de', 'cd', 'bd']);
    const crossing = graph.edges.find(edge => edge.logicalEdgeId === 'cd');
    assert.deepEqual([...compact.marked], [crossing.id]);
  }
});

function compareDirections(graph) {
  const observed = buildNeighborhood(graph);
  const compact = buildNeighborhood(graph, { observe: false });
  const ids = graph.layers.flatMap(layer => layer.nodeIds);
  assert.deepEqual([...compact.marked], [...observed.marked]);
  for (const horizontal of ['RIGHT', 'LEFT']) for (const vertical of ['DOWN', 'UP']) {
    const run = context => compactBlocks(context, alignBlocks(context, horizontal, vertical));
    const expected = run(observed), actual = run(compact);
    const direction = horizontal + vertical;
    for (const field of ['root', 'align', 'innerShift', 'onlyDummies', 'sink', 'shift', 'nodeY']) {
      assert.deepEqual(ids.map(id => [id, actual[field].get(id)]), [...expected[field]], direction + '/' + field);
    }
    for (const field of ['blocks', 'blockSize', 'y', 'classShifts']) {
      assert.deepEqual([...actual[field]], [...expected[field]], direction + '/' + field);
    }
    for (const field of ['classEdges', 'size', 'feasible']) {
      assert.deepEqual(actual[field], expected[field], direction + '/' + field);
    }
  }
}

function comparePlacement(graph, favorStraightEdges) {
  const input = { ...graph, options: { ...graph.options, favorStraightEdges } };
  const observed = placeNodes(input);
  const compact = placeNodes(input, { observe: false });
  assert.deepEqual(compact, { ...observed, phaseData: { ...observed.phaseData, candidates: [] } });
  assert.deepEqual(observed.phaseData.candidates.map(item => item.direction),
    ['RIGHTDOWN', 'RIGHTUP', 'LEFTDOWN', 'LEFTUP']);
  assert.ok(Object.isFrozen(observed.phaseData.candidates[0].root));
  return observed;
}

test('BK long-key lookup preserves all four candidates, observed evidence and permuted coordinates', () => {
  const graph = fixture();
  for (const edgeStraightening of [true, false]) {
    const input = { ...graph, options: { ...graph.options, edgeStraightening } };
    const reversed = { ...input, nodes: [...input.nodes].reverse(), edges: [...input.edges].reverse() };
    compareDirections(input);
    compareDirections(reversed);
    for (const favorStraightEdges of [true, false]) {
      const actual = comparePlacement(input, favorStraightEdges);
      const permuted = comparePlacement(reversed, favorStraightEdges);
      assert.deepEqual(permuted.phaseData, actual.phaseData);
      assert.deepEqual([...permuted.nodes].reverse(), actual.nodes);
    }
  }
});

test('BK with a long first key keeps the first feasible tie and the balanced selection', () => {
  const graph = fixture({ chain: true });
  compareDirections(graph);
  for (const favorStraightEdges of [true, false]) {
    const result = comparePlacement(graph, favorStraightEdges);
    assert.equal(result.phaseData.selected, favorStraightEdges ? 'RIGHTDOWN' : 'BALANCEDBALANCED');
    for (const candidate of result.phaseData.candidates) {
      assert.equal(candidate.feasible, true);
      assert.equal(candidate.size, 28);
    }
    assert.deepEqual(result.nodes.map(node => node.y), [0, 0, 0]);
  }
});

test('a failed or cancelled long-key sweep leaves the next neighborhood independent', () => {
  const graph = fixture();
  const original = structuredClone(graph);
  const failure = new Error('left port unavailable', { cause: new Error('port access') });
  const badPort = { get id() { throw failure; } };
  const nodes = [...graph.nodes, { id: 'later', ports: [badPort] }];
  assert.throws(() => buildNeighborhood({ ...graph, nodes }, { observe: false }), error => error === failure);
  const invalid = { ...graph, nodes: graph.nodes.map(node =>
    ({ ...node, margins: { ...node.margins, top: NaN } })) };
  assert.throws(() => placeNodes(invalid, { observe: false }), {
    name: 'AnchorLayeredPhaseError', code: 'no-feasible-bk-candidate',
    diagnostic: { phase: 'p4', invariant: 'no-feasible-bk-candidate', entityIds: [], detail: '' }
  });
  let checks = 0;
  const signal = { get aborted() { return ++checks === 3; } };
  assert.throws(() => placeNodes(graph, { observe: false, signal }), { name: 'AbortError' });
  assert.equal(checks, 3);
  assert.deepEqual(graph, original);
  compareDirections(graph);
});
