import assert from 'node:assert/strict';
import test from 'node:test';
import { layoutGraph } from '../../src/layout/anchor_layered/index.js';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';
import { optimizeRanks } from '../../src/layout/anchor_layered/network_simplex.js';
import { orientGraph } from '../../src/layout/anchor_layered/p1_orientation.js';
import { assignLayers } from '../../src/layout/anchor_layered/p2_layering.js';
import { buildProperGraph } from '../../src/layout/anchor_layered/proper_graph.js';
import { optimizeRanks as baseline } from '../reference/elk_native/p2_simplex_indexed_state_baseline.js';

const policy = { thoroughness: 1, balanceLayers: true };
const observedOptions = [undefined, {}, { observe: true }, { observe: 0 }, { observe: null }, { observe: '' }];

function summary({ objectiveWeightedSpan, optimal, iterationLimit, termination, pivotCount, zeroShiftCount,
  negativeCutCount }) {
  return { objectiveWeightedSpan, optimal, iterationLimit, termination, pivotCount, zeroShiftCount, negativeCutCount };
}

function assertDeepFrozen(value) {
  if (!value || typeof value !== 'object') return;
  assert.ok(Object.isFrozen(value));
  for (const child of Object.values(value)) assertDeepFrozen(child);
}

function arc(id, sourceNodeId, targetNodeId, weight = 1, minimumLength = 1) {
  return { id, sourceNodeId, targetNodeId, weight, minimumLength };
}

// Each block needs one exchange. In ID order the shifts alternate between
// zero (four tight edges) and two (the short branch has slack).
function blocks(count) {
  const ids = ['a'], edges = [];
  for (let i = 0; i < count; i++) {
    const key = 'block/' + String(i).padStart(2, '0') + '/';
    const b = key + 'b', c = key + 'c', d = key + 'd';
    ids.push(b, c, d);
    edges.push(arc(key + '0', 'a', b));
    if (i % 2 === 0) {
      edges.push(arc(key + '1', c, b), arc(key + '2', c, d), arc(key + '3', 'a', d, 8));
    } else {
      edges.push(arc(key + '1', b, d, 1, 3), arc(key + '2', 'a', c), arc(key + '3', c, d, 8));
    }
  }
  return { ids, edges };
}

function inputOf(ids, edges) {
  const nodes = ids.map(id => ({ id, width: 40, height: 80, ports: [] }));
  function port(nodeId, id, side) {
    const ports = nodes.find(node => node.id === nodeId).ports;
    ports.push({ id, side, x: side === 'EAST' ? 40 : 0, y: 10 * (ports.length + 1) });
    return id;
  }
  return { nodes, edges: edges.map(({ id, sourceNodeId, targetNodeId, weight, minimumLength }) => ({
    id, weight, minimumLength, physicalNetId: id,
    sourcePortId: port(sourceNodeId, id + '/out', 'EAST'),
    targetPortId: port(targetNodeId, id + '/in', 'WEST')
  })) };
}

test('only explicit observe=false omits simplex histories, including restored leaf identities', () => {
  const { ids, edges } = blocks(2);
  for (let i = 0; i < 34; i++) {
    ids.push('leaf/' + i);
    edges.push(arc('leaf/' + i, 'a', 'leaf/' + i));
  }
  const args = [ids.toReversed(), edges.toReversed(), policy, Object.freeze([1, 0, 3])];
  const expected = baseline(...args);
  assert.equal(expected.evidence.peeledNodeIds.length, 34);
  assert.deepEqual(expected.evidence.pivots.map(pivot => pivot.shift), [0, 2]);
  for (const options of [...observedOptions, { observe: false }]) {
    const actual = optimizeRanks(...args, options);
    assert.deepEqual([...actual.ranks], [...expected.ranks]);
    assert.deepEqual(actual.evidence, options?.observe === false ? summary(expected.evidence) : expected.evidence);
    if (options?.observe !== false) assert.equal(JSON.stringify(actual.evidence), JSON.stringify(expected.evidence));
  }
});

test('compact evidence counts final negative cuts even when the last permitted pivot succeeds', () => {
  // Both 145 and 148 nodes allow exactly 4 * floor(sqrt(n)) = 48 pivots.
  for (const count of [48, 49]) {
    const { ids, edges } = blocks(count);
    const expected = baseline(ids, edges, policy);
    const actual = optimizeRanks(ids, edges, policy, [], { observe: false });
    assert.deepEqual([...actual.ranks], [...expected.ranks]);
    assert.deepEqual(actual.evidence, summary(expected.evidence));
    assert.deepEqual(actual.evidence, {
      objectiveWeightedSpan: 24 * (11 + 15) + (count - 48) * 11,
      optimal: count === 48, termination: count === 48 ? 'optimal' : 'iteration-limit',
      iterationLimit: 48, pivotCount: 48, zeroShiftCount: 24, negativeCutCount: count - 48
    });
  }
});

test('compact P2 preserves component order, profile balancing and layer membership', () => {
  // The first tied component adds four occupants to layer 1. Without its
  // profile, u would stay on layer 1 instead of moving to layer 2.
  const edges = [...'ijkl'].map(id => arc('h' + id, 'h', id));
  edges.push(arc('xu', 'x', 'u'), arc('uw', 'u', 'w'), arc('xv', 'x', 'v', 1, 2),
    arc('vt', 'v', 't'), arc('tw', 't', 'w'));
  const input = inputOf([...'xwvutlhkjia'], edges.toReversed());
  const p1 = orientGraph(createCanonicalGraph(input, policy));
  const expected = assignLayers(p1);
  const { components } = expected.phaseData;
  assert.deepEqual(components.map(item => item.nodeIds), [[...'hijkl'], [...'tuvwx'], ['a']]);
  assert.deepEqual(components[1].balancing, [{ nodeId: 'u', from: 1, to: 2 }]);
  for (const options of observedOptions) {
    const full = assignLayers(p1, options);
    assert.deepEqual(full, expected);
    assertDeepFrozen(full);
  }
  const compact = assignLayers(p1, { observe: false });
  assert.deepEqual(compact, { ...expected, phaseData: { ...expected.phaseData, components: components.map(summary) } });
  const scratch = [compact, compact.nodes, compact.layers[0].nodeIds, compact.phaseData.components[0]];
  for (const node of compact.nodes) assertDeepFrozen(node);
  const proper = buildProperGraph(compact);
  for (const record of scratch) assert.equal(Object.isFrozen(record), false);
  for (const node of compact.nodes) {
    assert.equal(proper.nodes.find(value => value.id === node.id), node);
  }
  assertDeepFrozen(proper);
  assertDeepFrozen(p1);
});

test('compact P2 isolates mutable and shallowly frozen copies of P1 before proper graph reuse', () => {
  const { ids, edges } = blocks(1);
  const p1 = orientGraph(createCanonicalGraph(inputOf(ids, edges), policy));
  const expected = buildProperGraph(assignLayers(p1));
  for (const copy of [structuredClone(p1), Object.freeze(structuredClone(p1))]) {
    const proper = buildProperGraph(assignLayers(copy, { observe: false }));
    assertDeepFrozen(proper);
    copy.nodes[0].ports[0].anchor.x++;
    copy.edges[0].lineage.push('extra');
    assert.deepEqual(proper, expected);
  }
});

test('onPhase gets complete immutable P2 evidence and both paths publish identical frozen geometry', async () => {
  const { ids, edges } = blocks(1);
  const input = inputOf(ids, edges);
  const expected = assignLayers(orientGraph(createCanonicalGraph(input, policy)));
  const snapshots = [], progress = [], reported = [];
  const observed = await layoutGraph(input, { policy, onProgress(event) { reported.push(event); }, onPhase(graph) {
    if (graph.phase === 'p2') snapshots.push(graph);
  } });
  assert.deepEqual(snapshots, [expected]);
  assertDeepFrozen(snapshots[0]);
  const plain = await layoutGraph(input, { policy, onProgress(event) { progress.push(event); } });
  assert.deepEqual(progress.map(event => event.stage), ['P0', 'P1', 'P2', 'P3', 'P4', 'P5']);
  assert.deepEqual(progress, reported);
  assert.deepEqual(plain, observed);
  assertDeepFrozen(plain);
  assertDeepFrozen(observed);
});

test('P2 observation preserves cancellation and external IDs on failure', () => {
  const { ids, edges } = blocks(2);
  const p1 = orientGraph(createCanonicalGraph(inputOf(ids, edges), policy));
  // Postorder rounding at b leaves a negative cut with no entering edge.
  const outer = '0/outer-edge';
  const invalid = [arc(outer, 'a', 'b'), arc('c', 'b', 'c', 2), arc('d', 'b', 'd', 5),
    ...[...'efgh'].map(id => arc(id, 'b', id, 2 ** 52))];
  const failing = orientGraph(createCanonicalGraph(inputOf([...'abcdefgh'], invalid), policy));
  for (const observe of [true, false]) {
    let checks = 0;
    const signal = { get aborted() { return ++checks >= 5; } };
    const cancelled = { name: 'AbortError', message: 'Layout cancelled' };
    assert.throws(() => optimizeRanks(ids, edges, policy, [], { observe, signal }), cancelled);
    assert.throws(() => assignLayers(p1, { observe, signal: AbortSignal.abort() }), cancelled);
    assert.throws(() => assignLayers(failing, { observe }), {
      code: 'negative-cut-without-entering-edge',
      diagnostic: { phase: 'p2', invariant: 'negative-cut-without-entering-edge', entityIds: [outer], detail: '' }
    });
  }
});
