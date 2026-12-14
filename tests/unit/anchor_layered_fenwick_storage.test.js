import test from 'node:test';
import assert from 'node:assert/strict';
import { indexedSweepCounter } from '../../src/layout/anchor_layered/crossing_counter.js';
import { createSweepIndex } from '../../src/layout/anchor_layered/sweep_index.js';
import { orderLayers } from '../../src/layout/anchor_layered/p3_ordering.js';
import { countCrossings } from '../reference/elk_native/crossing_counter_baseline.js';
import { orderLayers as referenceOrder } from '../reference/elk_native/p3_before_h08_performance.js';

// A gap, narrow layers between wide layers and a local-only first layer
// exercise both kinds of resets. Local arcs on each side overlap and repeat.
function fixture(widths) {
  const rows = widths.map((width, layer) => Array.from({ length: width }, (_, index) => {
    const id = 'n' + layer + '/' + index;
    const ports = ['WEST', 'EAST'].map(side => ({ id: id + '/' + side, nodeId: id, side }));
    return { id, layer, ports, dummyRole: 'source_inverted' };
  }));
  const edges = [], logicalEdges = [], chains = [];
  function connect(a, from, b, to) {
    const id = 'edge' + edges.length;
    const sourcePortId = a.ports[from].id, targetPortId = b.ports[to].id;
    logicalEdges.push({ id, sourcePortId, targetPortId });
    edges.push({ id, sourceNodeId: a.id, targetNodeId: b.id, sourcePortId, targetPortId,
      logicalEdgeId: id, lineage: [id], segmentKind: a.layer === b.layer ? 'inverted_port' : 'inter_layer' });
    chains.push({ logicalEdgeId: id, segmentIds: [id], dummyNodeIds: [] });
  }
  for (const [layer, row] of rows.entries()) {
    const previous = rows[layer - 1] ?? [];
    for (let i = 0; i < Math.min(row.length, previous.length); i++) {
      connect(previous[i], 1, row[row.length - 1 - i], 0);
    }
    if (row.length >= 4) for (const side of [0, 1]) {
      connect(row[0], side, row.at(-2), side);
      connect(row[1], side, row.at(-1), side);
      connect(row[1], side, row.at(-1), side);
    }
  }
  const layers = rows.map((row, index) => ({ index, nodeIds: row.map(node => node.id) }));
  return { nodes: rows.flat(), layers, edges, logicalEdges, chains,
    inputDigest: 'a0b0c0d0', options: { randomSeed: 17, thoroughness: 3 } };
}

test('ordinal Fenwick storage clears just the active prefix for each cut and each local side', () => {
  for (const widths of [[], [0], [1], [17, 0, 2, 33, 5, 1, 33, 33]]) {
    const graph = fixture(widths), index = createSweepIndex(graph);
    const slots = graph.layers.map(layer => layer.nodeIds.map(id => index.byId.get(id)));
    const Float64 = globalThis.Float64Array, buffers = new Set(), cleared = [];
    let actual;
    // Keep interception synchronous and local to the counter. Count backing
    // stores by identity so views into the same allocation cost no extra bytes.
    try {
      globalThis.Float64Array = class extends Float64 {
        constructor(...args) { super(...args); buffers.add(this.buffer); }
        fill(value, ...range) {
          if (value === 0) cleared.push(this.length);
          return super.fill(value, ...range);
        }
      };
      actual = indexedSweepCounter(graph, index)(slots);
    } finally { globalThis.Float64Array = Float64; }
    assert.equal(actual, countCrossings(graph));
    assert.equal(buffers.size, widths.length ? 2 : 0);
    const largest = 2 * Math.max(0, ...widths);
    assert.deepEqual([...buffers].map(buffer => buffer.byteLength).sort((a, b) => a - b),
      widths.length ? [8 * (largest + 1), 8 * (largest + 2)] : []);
    const cuts = widths.slice(1), local = widths.filter(width => width >= 4).flatMap(width => [width, width]);
    assert.deepEqual(cleared, [...cuts, ...local].flatMap(width => [2 * width + 2, 2 * width + 1]));
  }
});

test('indexed counters isolate calls and match the original crossing score after each permutation', () => {
  const graph = fixture([8, 8, 2, 33, 33, 1, 16, 16, 0, 9]);
  const before = structuredClone(graph);
  const counters = [graph, { ...graph, nodes: graph.nodes.toReversed(), edges: graph.edges.toReversed() }]
    .map(input => {
      const index = createSweepIndex(input);
      const score = indexedSweepCounter(input, index);
      return layers => score(layers.map(ids => ids.map(id => index.byId.get(id))));
    });
  const results = new Set();
  for (const turn of [0, 1, 3, 5, 7, 0]) {
    const layers = graph.layers.map(({ nodeIds }, i) => {
      const offset = (turn * (i + 1)) % (nodeIds.length || 1);
      return nodeIds.slice(offset).concat(nodeIds.slice(0, offset));
    });
    const expected = countCrossings(graph, layers);
    results.add(expected);
    for (const score of counters) assert.equal(score(layers), expected);
  }
  assert.ok(results.size > 1);
  assert.deepEqual(graph, before);
});

test('counter creation reads each layer once and propagates the first failing getter unchanged', () => {
  const graph = fixture([4, 1, 6]), index = createSweepIndex(graph);
  const cause = new Error('inaccessible layer');
  const failure = new Error('nodeIds failed', { cause }), trace = [];
  const layers = graph.layers.map(({ index, nodeIds }) => ({ index, get nodeIds() {
    trace.push(index);
    if (index === 1) throw failure;
    return nodeIds;
  } }));
  assert.throws(() => indexedSweepCounter({ ...graph, layers }, index), error => error === failure);
  assert.deepEqual(trace, [0, 1]);
  const slots = graph.layers.map(({ nodeIds }) => nodeIds.map(id => index.byId.get(id)));
  assert.equal(indexedSweepCounter(graph, index)(slots), countCrossings(graph));
  let speciesReads = 0;
  class Layers extends Array {
    static get [Symbol.species]() { speciesReads++; return Layers; }
  }
  const derived = new Layers(...graph.layers);
  const score = indexedSweepCounter({ ...graph, layers: derived }, index);
  assert.equal(speciesReads, 1);
  assert.equal(score(slots), countCrossings(graph));
});

test('P3 cancellation, diagnostics and complete observed decisions survive a fresh run', () => {
  const graph = fixture([6, 2, 7, 5]);
  const damaged = structuredClone(graph);
  const invalid = damaged.nodes[0].ports[0];
  invalid.side = 'NORTH';
  assert.throws(() => orderLayers(damaged, { signal: AbortSignal.abort() }), error => {
    assert.equal(error.code, 'unsupported-flat-port-side');
    assert.equal(error.diagnostic.phase, 'p3');
    assert.deepEqual(error.diagnostic.entityIds, [invalid.id]);
    return true;
  });
  let checks = 0;
  assert.throws(() => orderLayers(graph, { signal: { get aborted() { return ++checks === 2; } } }),
    { name: 'AbortError' });
  assert.equal(checks, 2);
  const expected = referenceOrder(graph);
  const observed = orderLayers(graph);
  assert.deepEqual(observed, expected);
  assert.ok(observed.phaseData.events.some(event => event.event === 'candidate' && Object.isFrozen(event.layers[0])));
  assert.deepEqual(orderLayers(graph, { observe: false }),
    { ...expected, phaseData: { ...expected.phaseData, events: [] } });
});
