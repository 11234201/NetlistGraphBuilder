import assert from 'node:assert/strict';
import test from 'node:test';
import { layoutGraph } from '../../src/layout/anchor_layered/anchor.js';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';
import { orientGraph } from '../../src/layout/anchor_layered/p1_orientation.js';
import { assignLayers } from '../../src/layout/anchor_layered/p2_layering.js';
import { buildProperGraph } from '../../src/layout/anchor_layered/proper_graph.js';
import { orderLayers } from '../../src/layout/anchor_layered/p3_ordering.js';
import { mergeHyperedgeDummies } from '../../src/layout/anchor_layered/hyperedge_merge.js';
import { prepareLayoutPortGeometry, preparePortGeometry } from '../../src/layout/anchor_layered/port_geometry.js';
import { prepareLayoutSelfLoops, prepareSelfLoops } from '../../src/layout/anchor_layered/self_loops.js';

const hidden = { observe: false };
const node = (id, ports) => ({ id, width: 40, height: 50, ports });
const east = (id, y) => ({ id, side: 'EAST', x: 40, y });
const west = (id, y) => ({ id, side: 'WEST', x: 0, y, borderOffset: -0 });

test('private port geometry shares exact records and distinguishes both signs of zero', () => {
  const graph = createCanonicalGraph({ nodes: [
    node('a', [west('w', 20), east('e', 20)]),
    node('b', [{ id: 'zero', side: 'WEST', x: 0, y: 15 }, east('same', 20)]),
    { ...node('c', [east('top', -0)]), margins: { top: -0 } },
    node('d', [{ ...east('offset', -5), borderOffset: 3, width: 1 }])
  ], edges: [] });
  const before = structuredClone(graph);
  const result = prepareLayoutPortGeometry(graph, hidden);
  const ordinary = preparePortGeometry(graph, hidden);
  assert.deepEqual(result, ordinary);
  const [a, b, c, d] = result.nodes;
  assert.equal(a, graph.nodes[0]);
  assert.notEqual(ordinary.nodes[0], a);
  assert.notEqual(ordinary.nodes[0].ports[0], a.ports[0]);
  assert.notEqual(b.ports, graph.nodes[1].ports);
  // Canonical side order puts the EAST port first.
  assert.equal(b.ports[0], graph.nodes[1].ports[0]);
  assert.equal(b.ports[1].x, -0);
  assert.equal(b.margins, graph.nodes[1].margins);
  assert.equal(c.ports, graph.nodes[2].ports);
  assert.equal(c.margins.top, 0);
  assert.equal(graph.nodes[2].margins.top, -0);
  assert.deepEqual(d.margins, { top: 5, right: 4, bottom: 0, left: 0 });
  assert.ok([result, result.nodes, b.ports, b.ports[1], c.margins, d].every(Object.isFrozen));
  assert.deepEqual(graph, before);
  assert.equal(prepareLayoutPortGeometry(result, hidden).nodes, result.nodes);
});

function feedback(enabled) {
  const edges = [{ id: 'link', sourcePortId: 'south', targetPortId: 'sink', physicalNetId: 'n', minimumLength: 3 }];
  if (enabled) edges.push({ id: 'loop', sourcePortId: 'out', targetPortId: 'in', physicalNetId: 'feedback' });
  return { nodes: [node('a', [east('out', 15), east('south', 35), west('in', 35), west('north', 15)]),
    node('b', [west('sink', 25)])], edges };
}

for (const enabled of [false, true]) {
  test('private preparation and observed routing agree with loops ' + enabled, async () => {
    const input = feedback(enabled), before = structuredClone(input);
    const ranked = assignLayers(orientGraph(createCanonicalGraph(input)));
    const merged = mergeHyperedgeDummies(orderLayers(buildProperGraph(ranked)));
    const geometry = prepareLayoutPortGeometry(merged, hidden);
    const actual = prepareLayoutSelfLoops(geometry, hidden);
    assert.deepEqual(actual, prepareSelfLoops(preparePortGeometry(merged)));
    assert.equal(actual.nodes === geometry.nodes, !enabled);
    assert.equal(actual.selfLoopRoutes.length, Number(enabled));
    if (enabled) {
      // The connected EAST port between the loop endpoints forces the northern path.
      assert.equal(actual.selfLoopRoutes[0].bendPoints[1].y, -10);
      assert.throws(() => prepareLayoutSelfLoops(geometry, { ...hidden, signal: AbortSignal.abort() }),
        { name: 'AbortError' });
    }
    const stages = [];
    const observed = await layoutGraph(input, { onPhase(graph) {
      if (['hyperedge_merge', 'port_geometry'].includes(graph.phase)) stages.push(graph);
    } });
    assert.equal(stages.length, 3);
    assert.notEqual(stages[0].nodes[0].ports[0], stages[1].nodes[0].ports[0]);
    assert.notEqual(stages[1].nodes, stages[2].nodes);
    const clone = structuredClone(stages);
    clone[1].nodes[0].ports[0].x++;
    assert.deepEqual(clone[0], stages[0]);
    assert.deepEqual(await layoutGraph(input), observed);
    const reversed = { nodes: input.nodes.toReversed().map(n => ({ ...n, ports: n.ports.toReversed() })),
      edges: input.edges.toReversed() };
    assert.deepEqual(await layoutGraph(reversed), observed);
    assert.deepEqual(input, before);
  });
}

test('geometry diagnostics and standalone accessor failures retain their original scope', async () => {
  const input = feedback(false);
  input.nodes[0].ports[0].borderOffset = NaN;
  const failure = { code: 'invalid-border-offset',
    diagnostic: { phase: 'port_geometry', invariant: 'invalid-border-offset', entityIds: ['out'], detail: '' } };
  await assert.rejects(layoutGraph(input), failure);
  await assert.rejects(layoutGraph(input, { onPhase() {} }), failure);
  const error = new Error('inaccessible endpoint', { cause: new Error('replay') });
  const edge = Object.freeze({ get sourcePortId() { throw error; } });
  const frozen = Object.freeze({ selfLoops: [], edges: [edge], nodes: [] });
  assert.throws(() => prepareSelfLoops(frozen, hidden), caught => caught === error);
  const port = Object.freeze({ side: 'EAST', get x() { throw error; } });
  assert.throws(() => preparePortGeometry({ nodes: [node('n', [port])] }, hidden), caught => caught === error);
});
