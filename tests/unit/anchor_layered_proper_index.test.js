import assert from 'node:assert/strict';
import test from 'node:test';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';
import { orientGraph } from '../../src/layout/anchor_layered/p1_orientation.js';
import { assignLayers } from '../../src/layout/anchor_layered/p2_layering.js';
import { buildProperGraph } from '../../src/layout/anchor_layered/proper_graph.js';
import { mergeHyperedgeDummies } from '../../src/layout/anchor_layered/hyperedge_merge.js';
import { IdMap } from '../../src/layout/anchor_layered/id_map.js';
import { ProperIndex, mergeDummyLineage, hasDummyLineage } from '../../src/layout/anchor_layered/proper_index.js';
import { validateProperGraph } from '../../src/layout/anchor_layered/validate_proper.js';

function fanout(count = 4) {
  const targets = Array.from({ length: count }, (_, i) => `sink-${i}`);
  const nodes = ['driver', ...targets].map(id => ({
    id, width: 40, height: 20, ports: [{ id: id + ':p', side: id === 'driver' ? 'EAST' : 'WEST',
      x: id === 'driver' ? 40 : 0, y: 10 }]
  }));
  const edges = targets.map(id => ({
    id: 'to-' + id, physicalNetId: 'fanout', minimumLength: 2,
    sourcePortId: 'driver:p', targetPortId: id + ':p'
  }));
  return mergeHyperedgeDummies(buildProperGraph(assignLayers(orientGraph(createCanonicalGraph({ nodes, edges })))));
}

function rejected(graph, invariant, ...entityIds) {
  assert.throws(() => validateProperGraph(graph), {
    name: 'AnchorLayeredPhaseError', code: invariant,
    diagnostic: { phase: 'proper', invariant, entityIds, detail: '' }
  });
}

test('long ID hints preserve Map identity, collision handling, deletion and insertion order', () => {
  const suffix = 'z'.repeat(96), prefix = 'x'.repeat(21952);
  const [a, b, c, missing] = ['a', 'b', 'c', 'd'].map(name => prefix + name + suffix);
  const entries = [[suffix, 4], [a, 0], ['short', 1], [b, undefined], [undefined, 7], [c, 2]];
  const expected = new Map(entries), actual = new IdMap(entries);
  function check() {
    assert.equal(actual.size, expected.size);
    assert.deepEqual([...actual], [...expected]);
    assert.deepEqual([...actual.keys()], [...expected.keys()]);
    assert.deepEqual([...actual.values()], [...expected.values()]);
    for (const id of [a, b, c, missing, suffix, 'short', undefined]) {
      assert.equal(actual.has(id), expected.has(id));
      assert.equal(actual.get(id), expected.get(id));
    }
  }
  check();
  for (const id of [missing, a, b, a, c, suffix]) {
    assert.equal(actual.delete(id), expected.delete(id));
    check();
  }
  for (const map of [expected, actual]) map.set(b, 10).set(a, 20).set(b, 30);
  check();
  for (const map of [expected, actual]) {
    map.clear();
    map.set(c, 9);
  }
  check();
  const opaque = new Proxy({}, { getPrototypeOf() { throw new Error('key inspected'); } });
  actual.set(opaque, false);
  assert.equal([...actual.keys()].at(-1), opaque);
  assert.equal([...actual.entries()].at(-1)[0], opaque);
  assert.ok(actual.delete(opaque));
});

test('long proper slots and lineage preserve complete IDs through reuse, reordering and truncation', () => {
  const prefix = 'x'.repeat(33472), suffix = 'y'.repeat(80);
  const a = prefix + 'a' + suffix, b = prefix + 'b' + suffix, c = prefix + 'c' + suffix;
  const ids = ['short', a, b, prefix + 'd'];
  const fresh = new ProperIndex();
  fresh.append(ids[0]);
  const published = fresh.finish();
  for (const id of ids.slice(1)) fresh.append(id);
  assert.deepEqual([...published], [['short', 0]]);
  const slots = fresh.finish();
  for (const next of [ids, ['short'], ['short', a], ['short', a, c, b], [a, 'short', b]]) {
    const index = new ProperIndex(slots);
    for (const id of next) {
      assert.equal(index.has(id), false);
      index.append(id);
      assert.equal(index.has(id), true);
    }
    const result = index.finish();
    if (next === ids) assert.equal(result, slots);
    assert.deepEqual([...result], next.map((id, i) => [id, i]));
    assert.deepEqual([...slots.keys()], ids);
  }
  const input = [[b, a], [b], ['short']];
  const lineage = mergeDummyLineage(input);
  assert.deepEqual(lineage, [...new Set(input.flat())].sort());
  assert.ok(Object.isFrozen(lineage));
  assert.ok(hasDummyLineage(lineage, a));
  assert.equal(hasDummyLineage(lineage, c), false);
});

test('long hierarchical names stay public across namespaces and retain JSON lexical ordering', () => {
  const root = '\\chip/path.' + 'x'.repeat(16400);
  const source = root + '"', target = root + 'A';
  const nodes = [source, target].map(id => ({
    id, width: 40, height: 20,
    ports: [{ id, side: id === source ? 'EAST' : 'WEST', x: id === source ? 40 : 0, y: 10 }]
  }));
  const edges = [source, target].map(id => ({ id, sourcePortId: source, targetPortId: target,
    minimumLength: 11, physicalNetId: id }));
  const run = input => buildProperGraph(assignLayers(orientGraph(createCanonicalGraph(input))));
  const before = structuredClone({ nodes, edges });
  const graph = run({ nodes, edges });
  assert.deepEqual(run({ nodes: [...nodes].reverse(), edges: [...edges].reverse() }), graph);
  assert.deepEqual({ nodes, edges }, before);
  const segment = (id, index) => 'segment:' + JSON.stringify([id, index]);
  const strings = graph.edges.map(edge => edge.id);
  assert.deepEqual(strings, edges.flatMap(({ id }) => Array.from({ length: 11 }, (_, i) => segment(id, i))).sort());
  assert.ok(strings.indexOf(segment(target, 10)) < strings.indexOf(segment(target, 2)));
  assert.ok(strings.indexOf(segment(target, 2)) < strings.indexOf(segment(source, 2)));
  const broken = structuredClone(graph);
  broken.edges[1].id = broken.edges[0].id;
  rejected(broken, 'duplicate-segment', broken.edges[0].id);
  assert.equal(validateProperGraph(graph), graph);
});

test('proper ID slots share an exact sequence and detach on the first change or removed tail', () => {
  const build = (ids, previous) => {
    const index = new ProperIndex(previous);
    for (const id of ids) {
      assert.equal(index.has(id), false);
      index.append(id);
    }
    return index.finish();
  };
  const ids = ['a', 'b', 'c'], slots = build(ids);
  assert.equal(build(ids, slots), slots);
  for (const next of [[], ['a'], ['a', 'c', 'b'], ['a', 'x', 'b'], [...ids, 'd']]) {
    assert.deepEqual([...build(next, slots)], next.map((id, i) => [id, i]));
    assert.deepEqual([...slots.keys()], ids);
  }
  const repeated = new ProperIndex(slots);
  repeated.append('a');
  repeated.append('c');
  assert.equal(repeated.has('a'), true);
  // A reordering reuses only the prefix. The old suffix must not mask
  // duplicates in either the new suffix or another concurrent reader.
  const reader = new ProperIndex(slots);
  reader.append('a');
  assert.equal(reader.has('b'), false);
  assert.equal(repeated.has('c'), true);
  assert.equal(repeated.has('b'), false);
  assert.deepEqual([...repeated.finish()], [['a', 0], ['c', 1]]);
  reader.append('b');
  reader.append('c');
  assert.equal(reader.finish(), slots);
  assert.deepEqual([...build(['a', undefined], build(['a']))], [['a', 0], [undefined, 1]]);
});

test('same segments can change layer order, node records and port ownership without reusing stale state', () => {
  const graph = fanout(), next = structuredClone(graph);
  next.edges = graph.edges;
  next.layers.at(-1).nodeIds.reverse();
  assert.equal(validateProperGraph(next), next);
  const driver = next.nodes[0], adjacent = next.nodes[1];
  // Flattened port IDs and order remain identical. Only the owner changes.
  const port = driver.ports.pop();
  adjacent.ports.unshift({ ...port, nodeId: adjacent.id });
  rejected(next, 'invalid-endpoint', next.edges.find(edge => edge.sourcePortId === port.id).id);
  assert.equal(validateProperGraph(graph), graph);
});

test('shallow freezes, same-length permutations and failures never publish incorrect proper indexes', () => {
  const graph = Object.freeze(structuredClone(fanout()));
  assert.equal(validateProperGraph(graph), graph);
  for (const list of [graph.nodes, graph.edges, graph.logicalEdges, graph.chains]) list.reverse();
  assert.equal(validateProperGraph(graph), graph);
  const first = graph.nodes[0], second = graph.nodes[1];
  const portId = second.ports[0].id;
  second.ports[0].id = first.ports[0].id;
  const layer = graph.layers[first.layer];
  layer.nodeIds.push(first.id);
  graph.edges[1].id = graph.edges[0].id;
  rejected(graph, 'invalid-port', first.ports[0].id);
  second.ports[0].id = portId;
  rejected(graph, 'invalid-layer-member', first.id);
  layer.nodeIds.pop();
  rejected(graph, 'duplicate-segment', graph.edges[0].id);

  const broken = { ...graph, get edges() { throw new Error('read edges too early'); } };
  second.id = first.id;
  rejected(broken, 'duplicate-node', first.id);
});

test('proper validation preserves errors from live ID accessors before later topology errors', () => {
  const graph = structuredClone(fanout());
  validateProperGraph(graph);
  const port = graph.nodes[0].ports[0], id = port.id;
  const error = new Error('port access failed', { cause: new Error('unavailable ID') });
  let reads = 0;
  Object.defineProperty(port, 'id', { get() {
    if (++reads === 2) throw error;
    return id;
  } });
  graph.layers.pop();
  assert.throws(() => validateProperGraph(graph), actual => actual === error);
});

test('a changing ID that overwrites an earlier slot cannot pollute the next validation', () => {
  for (const warm of [false, true]) {
    const empty = { nodes: [], layers: [], edges: [], logicalEdges: [], chains: [] };
    if (warm) validateProperGraph(empty);
    let reads = 0;
    const graph = { ...empty, layers: [{ index: 0, nodeIds: ['a'] }], nodes: [
      { id: 'a', layer: 0, ports: [] },
      { get id() { return ++reads === 1 ? 'b' : 'a'; }, layer: 0, ports: [] }
    ] };
    // The original Map checks 'b' then writes 'a' at ordinal 1.
    assert.equal(validateProperGraph(graph), graph);
    assert.equal(reads, 2);
    assert.equal(validateProperGraph(empty), empty);
  }
});

test('a shared dummy keeps sorted immutable lineage and external lineage is checked on every submission', () => {
  const graph = fanout(64);
  const dummies = graph.nodes.filter(node => node.kind === 'long_edge');
  assert.equal(dummies.length, 1);
  const [dummy] = dummies;
  assert.ok(Object.isFrozen(dummy.lineage));
  assert.deepEqual(dummy.lineage, graph.logicalEdges.map(edge => edge.id).sort());
  assert.equal(validateProperGraph(graph), graph);
  const lineage = [...dummy.lineage], last = lineage.at(-1);
  let value = last;
  Object.defineProperty(lineage, lineage.length - 1, { get: () => value });
  const changed = Object.freeze({ ...graph, nodes: graph.nodes.map(node =>
    node === dummy ? { ...node, lineage: Object.freeze(lineage) } : node) });
  assert.equal(validateProperGraph(changed), changed);
  value = 'other';
  rejected(changed, 'broken-dummy-chain', last);
  value = last;
  assert.equal(validateProperGraph(changed), changed);
  const chains = structuredClone(graph.chains);
  chains[1].segmentIds[0] = chains[0].segmentIds[0];
  rejected({ ...graph, chains }, 'broken-lineage', chains[1].logicalEdgeId);
  assert.equal(validateProperGraph(graph), graph);
});
