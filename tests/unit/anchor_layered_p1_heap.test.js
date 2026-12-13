import assert from 'node:assert/strict';
import test from 'node:test';
import {createCanonicalGraph} from '../../src/layout/anchor_layered/ir.js';
import {orientGraph} from '../../src/layout/anchor_layered/p1_orientation.js';
import {orientGraph as reference} from '../reference/elk_native/p1_before_first_heap.js';

test('P1 ordinal heaps preserve every first-member decision and feedback edge',()=>{
  for(let seed=0;seed<100;seed++){
    const count=5+seed%19,nodes=Array.from({length:count},(_,i)=>({id:`n:${i}`,width:20,height:30,
      ports:[{id:`i:${i}`,side:'WEST',x:0,y:10},{id:`o:${i}`,side:'EAST',x:20,y:10}]}));
    const edges=Array.from({length:count*2},(_,i)=>({id:`e:${i}`,physicalNetId:`net:${i}`,sourcePortId:`o:${(i*7+seed)%count}`,
      targetPortId:`i:${(i*11+seed+1)%count}`,directionPriority:i%5}));
    const canonical=createCanonicalGraph({nodes,edges}),before=structuredClone(canonical);
    assert.deepEqual(orientGraph(canonical),reference(canonical));
    assert.deepEqual(orientGraph(createCanonicalGraph({nodes:nodes.toReversed(),edges:edges.toReversed()})),reference(canonical));
    assert.deepEqual(canonical,before);
  }
});

function graphOf(ids, links) {
  const nodes = ids.map((id, i) => ({ id, width: 20, height: 30,
    ports: [{ id: 'i' + i, side: 'WEST', x: 0, y: 10 }, { id: 'o' + i, side: 'EAST', x: 20, y: 10 }] }));
  const edges = links.map(([source, target, directionPriority = 0], i) => ({
    id: 'edge' + String(i).padStart(6, '0'), physicalNetId: 'fan' + source,
    sourcePortId: 'o' + source, targetPortId: 'i' + target, directionPriority, weight: i + 0.25
  }));
  return createCanonicalGraph({ nodes, edges });
}

function compareSteps(input) {
  const original = structuredClone(input);
  const expected = reference(input), actual = orientGraph(input);
  assert.deepEqual(actual.phaseData, expected.phaseData);
  assert.deepEqual(actual.edges, expected.edges);
  assert.deepEqual(input, original);
  return actual.phaseData.decisions;
}

test('outflow ties use IDs even when direct phase input orders sources and sinks differently', () => {
  const ids = ['z', 'a', '😀', '中', 'sink-z', 'sink-a', 'source-z', 'source-a'];
  const graph = graphOf(ids, [[0, 1], [1, 0], [2, 3], [3, 2], [6, 0], [7, 0]]);
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  const decisions = compareSteps({ ...graph, nodes: ids.map(id => byId.get(id)), edges: graph.edges.toReversed() });
  assert.deepEqual(decisions.slice(0, 5).map(({ nodeId, role }) => [nodeId, role]), [
    ['sink-z', 'sink'], ['sink-a', 'sink'], ['source-z', 'source'], ['source-a', 'source'],
    ['a', 'maximum-outflow']
  ]);
});

test('a sink created while draining sources still participates in this round of maximum outflow', () => {
  // 2^53 + 1 rounds to 2^53. Removing A therefore makes X a source
  // before the B -> X edge is removed. Removing X then makes B a sink.
  const graph = graphOf(['A', 'B', 'X'], [[0, 2, Number.MAX_SAFE_INTEGER], [1, 2], [2, 1]]);
  const decisions = compareSteps(graph);
  assert.deepEqual(decisions.map(({ nodeId, role }) => [nodeId, role]), [
    ['A', 'source'], ['X', 'source'], ['B', 'maximum-outflow']
  ]);
});

test('ordinary DAG peeling and P0 diagnostics precede any outflow selection', () => {
  const graph = graphOf(['d', 'c', 'b', 'a', 'isolated'], [[0, 1], [1, 2], [1, 3], [2, 3]]);
  assert.ok(compareSteps(graph).every(entry => entry.role === 'sink'));
  const invalid = { ...graph, edges: [{ ...graph.edges[0], directionPriority: Infinity }] };
  for (const run of [reference, orientGraph]) {
    assert.throws(() => run(invalid, { signal: AbortSignal.abort() }), {
      code: 'invalid-edge-policy',
      diagnostic: { phase: 'p0', invariant: 'invalid-edge-policy', entityIds: [graph.edges[0].id], detail: '' }
    });
  }
});

test('both repair directions match weighted parallel and cyclic decisions through large degree rounding', () => {
  let state = 0x30405;
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  const priorities = [-9, 0, 1, 7, 2 ** 31, 2 ** 32 - 1, Number.MAX_SAFE_INTEGER];
  for (let trial = 0; trial < 18; trial++) {
    const ids = Array.from({ length: 11 + trial }, (_, i) => 'n' + i);
    const links = [];
    for (let i = 0; i < ids.length; i++) {
      links.push([i, (i + 1) % ids.length], [i, (i + 1) % ids.length, 2 ** 32 - 1]);
      for (let j = 0; j < 5; j++) links.push([i, next() % ids.length, priorities[next() % priorities.length]]);
    }
    const graph = graphOf(ids, links);
    compareSteps(graph);
    compareSteps({ ...graph, nodes: graph.nodes.toReversed(), edges: graph.edges.toReversed() });
  }
});

test('many residual choices preserve the entire decision stream and phase cancellation checkpoints', () => {
  const pairs = 805;
  const ids = Array.from({ length: 2 * pairs }, (_, i) => 'id' + i);
  const graph = graphOf(ids, ids.map((_, i) => [i, i ^ 1]));
  const decisions = compareSteps(graph);
  assert.equal(decisions.filter(entry => entry.role === 'maximum-outflow').length, pairs);
  for (const run of [reference, orientGraph]) {
    let reads = 0;
    const signal = { get aborted() { return ++reads === 4; } };
    assert.throws(() => run(graph, { signal }), { name: 'AbortError' });
    assert.equal(reads, 4);
  }
});

test('CSR rows retain ordinal zero, repeated endpoints and every parallel incidence across 16-bit offsets', () => {
  const links = Array.from({ length: 32769 }, (_, i) =>
    i % 2 ? [0, 1, i % 9] : [1, 0, i === 0 ? 2 ** 32 - 1 : 0]);
  const graph = graphOf(['a', 'b', 'c'], links);
  const decisions = compareSteps(graph);
  assert.deepEqual(decisions.map(entry => entry.nodeId), ['c', 'b', 'a']);
  assert.equal(decisions.at(-1).outflow, 0);
});

test('CSR allocation rejects impossible lengths and preserves the original read error', () => {
  const empty = graphOf([], []);
  const edges = { length: Number.MAX_SAFE_INTEGER, *[Symbol.iterator]() {} };
  assert.throws(() => orientGraph({ ...empty, edges }), {
    name: 'RangeError', message: 'P1 incidence count outside JS array capacity'
  });
  const graph = graphOf(['a', 'b'], [[0, 1]]);
  const failure = new Error('priority read failed');
  for (const run of [reference, orientGraph]) {
    let reads = 0;
    const edge = { ...graph.edges[0], get directionPriority() {
      if (++reads === 2) throw failure;
      return 0;
    } };
    assert.throws(() => run({ ...graph, edges: [edge] }), error => error === failure);
    assert.equal(reads, 2);
  }
});

test('compact incidences do not bypass the independent working-edge lineage check', () => {
  const graph = graphOf(['a', 'b'], [[0, 1], [1, 0]]);
  const edges = graph.edges.map((edge, i) => i ? { ...edge, originalSourcePortId: 'stale' } : edge);
  for (const run of [reference, orientGraph]) {
    assert.throws(() => run({ ...graph, edges }), {
      code: 'reversal-lineage-mismatch',
      diagnostic: { phase: 'p1', invariant: 'reversal-lineage-mismatch', entityIds: [edges[1].id], detail: '' }
    });
  }
});
