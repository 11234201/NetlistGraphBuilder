import assert from 'node:assert/strict';
import test from 'node:test';
import { RoutingArcs } from '../../src/layout/anchor_layered/routing_arcs.js';
import { buildDependencies, pairDependencies } from '../../src/layout/anchor_layered/routing_dependencies.js';
import { feedbackDependencies, orientRoutingDependencies } from '../../src/layout/anchor_layered/routing_cycles.js';
import { assignBoundarySlots } from '../../src/layout/anchor_layered/routing_slots.js';
import { splitCriticalCycles } from '../../src/layout/anchor_layered/routing_split.js';
import { buildDependencies as reference } from '../reference/elk_native/p5_dependency_order_baseline.js';

function segment(id, left, right) {
  return { id, incoming: [left], outgoing: [right], start: Math.min(left, right), end: Math.max(left, right) };
}

test('P5 skips IDs for a straight segment and checks endpoints before reading arc costs', () => {
  const fail = () => { throw new Error('unexpected property read'); };
  const straight = { start: 0, end: 0, get id() { return fail(); } };
  const segments = [segment('a', 0, 60), segment('b', 60, 0)];
  assert.deepEqual(pairDependencies(straight, segments[1], 0.2, 10), []);
  const missing = { source: 'missing', target: 'b', get type() { return fail(); }, get weight() { return fail(); } };
  assert.throws(() => feedbackDependencies(segments, [missing], true),
    error => error.code === 'missing-dependency-segment' && error.diagnostic.phase === 'p5');
  const regular = { source: 'a', target: 'b', type: 'REGULAR', get weight() { return fail(); } };
  const critical = { source: 'b', target: 'a', type: 'CRITICAL', weight: 1 };
  assert.deepEqual(feedbackDependencies(segments, [regular, critical], true),
    feedbackDependencies(segments, [critical], true));
});

function records(arcs) {
  const result = [];
  arcs.visit(arcs.ids, (source, target, type, weight, handle) => {
    assert.equal(handle, result.length);
    result.push({ source, target, type, weight });
  });
  assert.equal(result.length, arcs.length);
  return result;
}

function compareDecisions(segments, packed, expected) {
  const orient = dependencies => {
    const connected = [];
    const result = orientRoutingDependencies(segments, dependencies, {
      connect: (from, to) => connected.push([from, to])
    });
    return { connected, result };
  };
  assert.deepEqual(orient(packed), orient(expected));
  assert.deepEqual(feedbackDependencies(segments, packed), feedbackDependencies(segments, expected));
  for (const observe of [false, true]) {
    assert.deepEqual(assignBoundarySlots(segments, packed, { observe }),
      assignBoundarySlots(segments, expected, { observe }));
  }
  assert.deepEqual(records(packed), expected);
}

test('compact P5 retains serialized pair order, raw-ID direction and every dense dependency across blocks', () => {
  const suffixes = ['a"', 'a\\', 'a\n', 'a\u0000', 'á', '中', '😀', '\ud800', '10', '2'];
  const segments = Array.from({ length: 104 }, (_, i) =>
    segment('common/'.repeat(12) + suffixes[i % suffixes.length] + '/' + i, i, 1000 + (i % 5 ? i : -i)));
  segments.push(segment('!straight', 10, 10));
  const before = structuredClone(segments);
  for (const focusIds of [undefined, new Set([segments[0].id, segments[9].id]), new Set()]) {
    const expected = reference(segments, 0, 0, { focusIds });
    for (const order of [segments, segments.toReversed()]) {
      const { dependencies, candidatePairCount, segmentCount } = buildDependencies(order, 0, 0, { compact: true, focusIds });
      assert.equal(candidatePairCount, expected.candidatePairCount);
      assert.equal(segmentCount, expected.segmentCount);
      assert.deepEqual(records(dependencies), expected.dependencies);
      if (!focusIds) {
        assert.ok(dependencies.blocks.length > 1);
        assert.ok(expected.dependencies.some(edge => edge.weight === 0));
        assert.ok(expected.dependencies.some(edge => edge.weight > 0));
      }
      compareDecisions(order, dependencies, expected.dependencies);
    }
  }
  assert.deepEqual(segments, before);
});

test('compact P5 allocates no arc blocks for overlapping envelopes with no dependency', () => {
  const segments = [
    { id: 'a', incoming: [0], outgoing: [4], start: 0, end: 10 },
    { id: 'b', incoming: [16], outgoing: [20], start: 8, end: 20 }
  ];
  const { dependencies, candidatePairCount } = buildDependencies(segments, 0, 0, { compact: true });
  assert.equal(candidatePairCount, 1);
  assert.equal(dependencies.length, 0);
  assert.deepEqual(dependencies.blocks, []);
  compareDecisions(segments, dependencies, []);
});

test('compact P5 preserves parallel and zero arcs, fractional weights and rightward slots', () => {
  const segments = ['c', 'b', 'a'].map(id => ({ id, incoming: id === 'a' ? [0] : [] }));
  const packed = new RoutingArcs(segments);
  const expected = [];
  for (const [from, to, weight] of [[2, 1, 0], [2, 1, 0], [1, 2, 0], [1, 0, 2 ** 34 + 0.25], [2, 1, 1.5]]) {
    packed.append(from, to, 'REGULAR', weight);
    expected.push({ source: segments[from].id, target: segments[to].id, type: 'REGULAR', weight });
  }
  packed.append(2, 0, 'CRITICAL', 1);
  expected.push({ source: 'a', target: 'c', type: 'CRITICAL', weight: 1 });
  compareDecisions(segments, packed, expected);
  assert.deepEqual(packed.takeRecords(), expected);
  assert.deepEqual(packed.blocks, []);
});

test('compact P5 transfers a critical cycle to the exact splitter and retains cancellation and diagnostics', () => {
  const segments = [segment('b', 60, 0), segment('a', 0, 60)];
  const expected = reference(segments, 0.2, 10).dependencies;
  const { dependencies } = buildDependencies(segments, 0.2, 10, { compact: true });
  const failure = code => error => error.code === code && error.diagnostic.phase === 'p5' &&
    error.diagnostic.invariant === code;
  assert.deepEqual(records(dependencies), expected);
  assert.deepEqual(feedbackDependencies(segments, dependencies, true), feedbackDependencies(segments, expected, true));
  assert.throws(() => assignBoundarySlots(segments, dependencies, { observe: false }), failure('unresolved-critical-cycle'));
  assert.throws(() => assignBoundarySlots(segments.slice(1), dependencies), failure('missing-dependency-segment'));
  assert.throws(() => splitCriticalCycles(segments, dependencies, 0.2, 10, { signal: AbortSignal.abort() }),
    { name: 'AbortError' });
  assert.deepEqual(records(dependencies), expected);
  const result = splitCriticalCycles(segments, dependencies, 0.2, 10);
  assert.deepEqual(result, splitCriticalCycles(segments, expected, 0.2, 10));
  assert.equal(result.splits.length, 1);
  assert.deepEqual(dependencies.blocks, []);
});
