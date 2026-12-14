import assert from 'node:assert/strict';
import test from 'node:test';
import { addPortSlot } from '../../src/layout/anchor_layered/port_index.js';
import { ProperIndex } from '../../src/layout/anchor_layered/proper_index.js';
import { validateMergeInput } from '../../src/layout/anchor_layered/validate_proper.js';
import { createSweepIndex } from '../../src/layout/anchor_layered/sweep_index.js';
import { indexedSweepCounter } from '../../src/layout/anchor_layered/crossing_counter.js';
import { countCrossings } from '../reference/elk_native/crossing_counter_baseline.js';

const long = tag => tag.padStart(16_320, 'x') + 'z'.repeat(64);
const entries = ids => ids.map((id, i) => [id, i]);

test('proper port indexes share only an exact sequence and page every rebuilt prefix', () => {
  const ids = ['short', long('a'), long('b'), 'd', long('c'), 'f', 'g'];
  const written = [];
  function add(slots, id, ordinal) {
    written.push([id, ordinal]);
    return addPortSlot(slots, id, ordinal, true, 2);
  }
  function submit(names, previous) {
    written.length = 0;
    const index = new ProperIndex(previous, add);
    for (const id of names) {
      assert.equal(index.has(id), false);
      index.append(id);
      assert.equal(index.has(id), true);
    }
    return index.finish();
  }
  const original = submit(ids);
  assert.equal(submit(ids, original), original);
  assert.deepEqual(written, []);
  const reader = new ProperIndex(original, add);
  reader.append(ids[0]);
  for (const next of [[], ids.slice(0, 2), ids.slice(0, 5), [...ids, 'h'], ids.toReversed(),
    [...ids.slice(0, 4), 'f', 'g', long('c')], [...ids.slice(0, 3), 'new', 'f']]) {
    const result = submit(next, original);
    assert.deepEqual(written, entries(next));
    assert.deepEqual([...result], entries(next));
    assert.deepEqual([...result.keys()], next);
    const expected = new Map(entries(next));
    for (const id of ids) assert.equal(result.get(id), expected.get(id));
    assert.deepEqual([...original], entries(ids));
  }
  for (const id of ids.slice(1)) reader.append(id);
  assert.equal(reader.finish(), original);
  reader.append('late');
  assert.deepEqual([...reader.finish()], entries([...ids, 'late']));
  assert.deepEqual([...original], entries(ids));
});

test('port validation keeps earlier readers independent after a rejected resubmission', () => {
  const ids = ['a', long('b'), 'c', long('d')];
  const node = { id: 'n', layer: 0, ports: ids.map(id => ({ id, nodeId: 'n' })) };
  const graph = { nodes: [node], layers: [{ index: 0, nodeIds: ['n'] }], edges: [], logicalEdges: [], chains: [] };
  const first = validateMergeInput(graph);
  node.ports.reverse();
  const second = validateMergeInput(graph);
  node.ports[3].id = ids[3];
  assert.throws(() => validateMergeInput(graph), {
    code: 'invalid-port', diagnostic: { phase: 'proper', invariant: 'invalid-port', entityIds: [ids[3]], detail: '' }
  });
  node.ports.pop();
  const third = validateMergeInput(graph);
  assert.equal(third.portCount, 3);
  assert.throws(() => third.portSlot('a'), { code: 'invalid-port' });
  assert.deepEqual(ids.map(id => first.portSlot(id)), [0, 1, 2, 3]);
  assert.deepEqual(ids.map(id => second.portSlot(id)), [3, 2, 1, 0]);
});

function fixture() {
  function node(id, layer, ports) {
    return { id, layer, ports: ports.map(name => ({ id: name, nodeId: id, side: layer ? 'WEST' : 'EAST' })) };
  }
  const nodes = [node('a', 0, ['unused', 'a1', long('a')]), node('b', 0, [long('b')]), node('empty', 0, []),
    node('c', 1, [long('c'), 'c1']), node('d', 1, ['d1', 'd0', long('d')])];
  const pairs = [[long('a'), 'd0'], [long('b'), long('c')], ['a1', 'd1'], [long('a'), 'd0'], ['a1', long('d')]];
  const owners = new Map(nodes.flatMap(n => n.ports.map(port => [port.id, n.id])));
  const edges = pairs.map(([sourcePortId, targetPortId], i) => ({
    id: 'e' + i, segmentKind: 'inter_layer', sourcePortId, targetPortId,
    sourceNodeId: owners.get(sourcePortId), targetNodeId: owners.get(targetPortId)
  }));
  const layers = [['a', 'b', 'empty'], ['c', 'd']].map((nodeIds, index) => ({ index, nodeIds }));
  return { nodes, edges, layers };
}

test('paged sweep ordinals preserve both adjacency orders and crossing scores under permutations', () => {
  const input = fixture(), before = structuredClone(input);
  for (const nodes of [input.nodes, input.nodes.toReversed()]) for (const edges of [input.edges, input.edges.toReversed()]) {
    const graph = { ...input, nodes, edges };
    const names = nodes.flatMap(n => n.ports.map(port => port.id));
    const slots = new Map(entries(names));
    const source = edges.map(edge => slots.get(edge.sourcePortId));
    const target = edges.map(edge => slots.get(edge.targetPortId));
    for (const width of [1, 2, 3, 8, 9]) {
      const index = createSweepIndex(graph, width);
      assert.deepEqual([...index.source], source);
      assert.deepEqual([...index.target], target);
      const start = [0];
      for (const node of nodes) start.push(start.at(-1) + node.ports.length);
      assert.deepEqual([...index.start], start);
      assert.deepEqual([...index.owner], nodes.flatMap((node, i) => node.ports.map(() => i)));
      for (const [direction, from, to] of [[index.incoming, target, source], [index.outgoing, source, target]]) {
        const lists = names.map(() => []);
        from.forEach((id, i) => lists[id].push(to[i]));
        assert.deepEqual([...direction.other], lists.flat());
        const offsets = [0];
        for (const list of lists) offsets.push(offsets.at(-1) + list.length);
        assert.deepEqual([...direction.offset], offsets);
      }
      const score = indexedSweepCounter(graph, index);
      for (const layers of [[['a', 'b', 'empty'], ['c', 'd']], [['b', 'empty', 'a'], ['c', 'd']]]) {
        assert.equal(score(layers.map(row => row.map(id => index.byId.get(id)))), countCrossings(input, layers));
      }
    }
  }
  assert.deepEqual(input, before);
});

test('capacity and getter failures leave earlier port snapshots and subsequent sweeps intact', () => {
  const index = new ProperIndex(undefined, (slots, id, n) => addPortSlot(slots, id, n, true, 1));
  const ports = Array.from({ length: 512 }, (_, i) => ({ id: 'p' + i }));
  for (const port of ports) index.append(port.id);
  const previous = index.finish();
  const capacity = { code: 'layout.port-index-capacity', diagnostic: { portCount: 512, pages: 512 } };
  assert.throws(() => index.append('overflow'), capacity);
  assert.equal(index.count, 512);
  assert.deepEqual([...previous], entries(ports.map(port => port.id)));
  const graph = { nodes: [{ id: 's', ports }], edges: [] };
  ports.push({ id: 'overflow' });
  assert.throws(() => createSweepIndex(graph, 1), capacity);
  const error = new Error('unreadable port', { cause: new Error('access failed') });
  ports[512] = { get id() { throw error; } };
  assert.throws(() => createSweepIndex(graph, 1), actual => actual === error);
  ports.pop();
  assert.deepEqual([...createSweepIndex(graph, 1).start], [0, 512]);
});
