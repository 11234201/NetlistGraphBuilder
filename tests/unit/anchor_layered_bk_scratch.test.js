import assert from 'node:assert/strict';
import test from 'node:test';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';
import { orientGraph } from '../../src/layout/anchor_layered/p1_orientation.js';
import { assignLayers } from '../../src/layout/anchor_layered/p2_layering.js';
import { buildProperGraph } from '../../src/layout/anchor_layered/proper_graph.js';
import { orderLayers } from '../../src/layout/anchor_layered/p3_ordering.js';
import { buildNeighborhood, alignBlocks, createPlacementAligner } from '../../src/layout/anchor_layered/bk_alignment.js';
import { compactBlocks } from '../../src/layout/anchor_layered/bk_compaction.js';
import { placeNodes } from '../../src/layout/anchor_layered/p4_placement.js';

const directions = [['RIGHT', 'DOWN'], ['RIGHT', 'UP'], ['LEFT', 'DOWN'], ['LEFT', 'UP']];

function fixture(reverse = false) {
  const nodes = [...'abcde'].map((id, i) => ({ id, width: 48, height: 36 + i, ports: [
    { id: id + '/in', side: 'WEST', x: 0, y: 8.25 },
    { id: id + '/aux', side: 'WEST', x: 0, y: 22.75 },
    { id: id + '/out', side: 'EAST', x: 48, y: 11.5 + i }
  ] }));
  const edges = ['ab', 'ac', 'bd', 'cd', 'de', 'ae'].map(id => ({
    id, physicalNetId: id[0], sourcePortId: id[0] + '/out',
    targetPortId: id[1] + (id === 'cd' || id === 'ae' ? '/aux' : '/in')
  }));
  if (reverse) {
    nodes.reverse();
    edges.reverse();
    for (const node of nodes) node.ports.reverse();
  }
  return orderLayers(buildProperGraph(assignLayers(orientGraph(createCanonicalGraph({ nodes, edges })))));
}

function capture(context, candidate) {
  const { horizontal, vertical, blocks, blockSize, alignmentEdges, classEdges, classShifts, y, feasible, size } = candidate;
  const snapshot = { horizontal, vertical, blocks, blockSize, alignmentEdges, classEdges, classShifts, y, feasible, size };
  for (const key of ['root', 'align', 'innerShift', 'onlyDummies', 'sink', 'shift', 'nodeY']) {
    snapshot[key] = context.rows.map(({ id }) => [id, candidate[key].get(id)]);
  }
  return structuredClone(snapshot);
}

test('reused BK scratch leaves all four observed and compact candidates intact across later alignments', () => {
  const align = createPlacementAligner();
  const retained = [];
  for (const observe of [false, true]) for (const edgeStraightening of [true, false]) {
    const input = fixture(!observe);
    const graph = { ...input, options: { ...input.options, edgeStraightening } };
    const before = structuredClone(graph);
    const context = buildNeighborhood(graph, { observe });
    for (const [horizontal, vertical] of directions) {
      const expected = compactBlocks(context, alignBlocks(context, horizontal, vertical));
      const actual = compactBlocks(context, align(context, horizontal, vertical));
      const snapshot = capture(context, expected);
      assert.deepEqual(capture(context, actual), snapshot);
      retained.push({ context, actual, snapshot });
    }
    assert.deepEqual(graph, before);
  }
  const empty = buildNeighborhood({ nodes: [], edges: [], layers: [] });
  assert.deepEqual(align(empty, 'RIGHT', 'UP'), alignBlocks(empty, 'RIGHT', 'UP'));
  for (const { context, actual, snapshot } of retained) assert.deepEqual(capture(context, actual), snapshot);
});

test('nested and failed port reads cannot corrupt a later direction or the original diagnostic', () => {
  const context = buildNeighborhood(fixture()), align = createPlacementAligner();
  const expected = alignBlocks(context, 'RIGHT', 'DOWN');
  const cause = new Error('inaccessible pin');
  const failure = Object.assign(new Error('port lookup', { cause }), { code: 'lookup-failed' });
  const broken = { ...context, ports: { get() { throw failure; } } };
  assert.throws(() => align(broken, 'RIGHT', 'DOWN'), error => error === failure);
  let nested;
  const reentrant = { ...context, ports: { get(id) {
    nested ??= align(context, 'LEFT', 'UP');
    return context.ports.get(id);
  } } };
  assert.deepEqual(align(reentrant, 'RIGHT', 'DOWN'), expected);
  assert.deepEqual(nested, alignBlocks(context, 'LEFT', 'UP'));
  assert.deepEqual(align(context, 'LEFT', 'DOWN'), alignBlocks(context, 'LEFT', 'DOWN'));
});

test('four-direction cancellation and reruns preserve selection, balance, evidence and errors', () => {
  const input = fixture(), permuted = fixture(true);
  for (const favorStraightEdges of [true, false]) {
    const graph = { ...input, options: { ...input.options, favorStraightEdges } };
    let reads = 0;
    assert.throws(() => placeNodes(graph, { observe: false, signal: { get aborted() { return ++reads === 4; } } }),
      { name: 'AbortError' });
    assert.equal(reads, 4);
    const observed = placeNodes(graph);
    assert.deepEqual(observed.phaseData.candidates.map(item => item.direction), directions.map(parts => parts.join('')));
    assert.ok(observed.phaseData.candidates.every(item => Object.isFrozen(item.align)));
    assert.deepEqual(placeNodes({ ...permuted, options: graph.options }), observed);
    assert.deepEqual(placeNodes(graph, { observe: false }),
      { ...observed, phaseData: { ...observed.phaseData, candidates: [] } });
    const invalid = { ...graph, nodes: graph.nodes.map(node => ({ ...node, margins: { ...node.margins, top: NaN } })) };
    assert.throws(() => placeNodes(invalid, { observe: false }), {
      name: 'AnchorLayeredPhaseError', code: 'no-feasible-bk-candidate',
      diagnostic: { phase: 'p4', invariant: 'no-feasible-bk-candidate', entityIds: [], detail: '' }
    });
  }
});
