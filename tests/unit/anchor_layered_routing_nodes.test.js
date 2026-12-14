import assert from 'node:assert/strict';
import test from 'node:test';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';
import { orientGraph } from '../../src/layout/anchor_layered/p1_orientation.js';
import { assignLayers } from '../../src/layout/anchor_layered/p2_layering.js';
import { buildProperGraph } from '../../src/layout/anchor_layered/proper_graph.js';
import { validateP4 } from '../../src/layout/anchor_layered/validate_p4.js';
import { createRoutingBoundaries } from '../../src/layout/anchor_layered/routing_segments.js';
import { routeEdges } from '../../src/layout/anchor_layered/p5_routing.js';
import { routingNodeLookup, withRoutingNodes } from '../../src/layout/anchor_layered/routing_nodes.js';
import { measureLayerAlignment } from '../../src/layout/anchor_layered/layer_alignment.js';
import { layoutGraph } from '../../src/layout/anchor_layered/index.js';
import { freezeRecord } from '../../src/layout/anchor_layered/protocol.js';

const long = id => 'n'.repeat(16_384) + id + 'x'.repeat(64);

function input(nameOf = long) {
  const nodes = ['a', 'b'].map((name, i) => ({ id: nameOf(name), width: 40, height: 24,
    ports: [{ id: name, x: i ? 0 : 40, y: 12, side: i ? 'WEST' : 'EAST' }] }));
  const edges = [{ id: 'ab', sourcePortId: 'a', targetPortId: 'b', physicalNetId: 'wire' }];
  return { nodes, edges };
}

function fixture() {
  const graph = buildProperGraph(assignLayers(orientGraph(createCanonicalGraph(input()))));
  return freezeRecord({ ...graph, phase: 'p4',
    nodes: graph.nodes.map(node => ({ ...node, order: 0, y: 80 * node.layer })) });
}

test('fresh proper slots resolve this P4 snapshot, even with permuted and replaced nodes and colliding ID suffixes', () => {
  const first = fixture();
  const next = freezeRecord({ ...first, nodes: first.nodes.toReversed().map(node => ({ ...node, y: node.y + 10 })) });
  for (const graph of [first, next, first]) {
    const expected = createRoutingBoundaries(graph, { compact: true, physicalAnchors: true });
    const widths = measureLayerAlignment(graph);
    withRoutingNodes(graph, () => {
      assert.equal(routingNodeLookup(graph), undefined);
      assert.equal(validateP4(graph), graph);
      const lookup = routingNodeLookup(graph);
      assert.equal(lookup.set, undefined);
      assert.equal(lookup.size, graph.nodes.length);
      assert.equal(lookup.get('unknown'), undefined);
      for (const node of graph.nodes) assert.equal(lookup.get(node.id), node);
      const routed = createRoutingBoundaries(graph, { compact: true, physicalAnchors: true });
      assert.equal(routed.nodes, lookup);
      assert.deepEqual(routed.boundaries, expected.boundaries);
      assert.deepEqual(measureLayerAlignment(graph), widths);
      withRoutingNodes(graph, () => {
        assert.equal(routingNodeLookup(graph), undefined);
        validateP4(graph);
        assert.notEqual(routingNodeLookup(graph), lookup);
      });
      assert.equal(routingNodeLookup(graph), lookup);
    });
    assert.ok(createRoutingBoundaries(graph, { compact: true }).nodes instanceof Map);
    const options = { physicalAnchors: true, observe: false };
    const reference = routeEdges(graph, options);
    assert.deepEqual(withRoutingNodes(graph, () => routeEdges(graph, options)), reference);
  }
});

test('direct P5 calls retain native map, custom traversal and getter failure semantics on frozen inputs', () => {
  const graph = fixture();
  const cause = new Error('pin model');
  const failure = new Error('node identity', { cause });
  const stack = failure.stack;
  let calls = 0;
  const nodes = graph.nodes.slice();
  Object.defineProperty(nodes, 'map', { value(callback) {
    calls++;
    const pairs = Array.prototype.map.call(this, callback);
    assert.deepEqual(pairs, graph.nodes.map(node => [node.id, node]));
    if (calls === 3) throw failure;
    return pairs;
  } });
  // Array metadata probes would observe a different operation sequence.
  const proxy = new Proxy(Object.freeze(nodes), {
    getPrototypeOf() { throw new Error('unexpected prototype check'); },
    getOwnPropertyDescriptor() { throw new Error('unexpected descriptor check'); }
  });
  const external = Object.freeze({ ...graph, nodes: proxy });
  assert.throws(() => routeEdges(external, { observe: false }), error =>
    error === failure && error.stack === stack && error.cause === cause);
  assert.equal(calls, 3);
  assert.ok(createRoutingBoundaries(external, { compact: true }).nodes instanceof Map);
  const sparse = [, { get id() { throw failure; } }];
  assert.throws(() => createRoutingBoundaries({ nodes: sparse }), error => error === failure);
});

test('P5 scopes clear on proper, placement, boundary, cancellation and callback failures', () => {
  const graph = fixture();
  const broken = structuredClone(graph);
  const source = broken.nodes.find(node => node.layer === 0);
  const port = source.ports[0];
  let checks = 0;
  const signal = { get aborted() { checks++; return true; } };
  const reject = expected => {
    assert.throws(() => withRoutingNodes(broken, () => routeEdges(broken, { signal, observe: false })), expected);
    assert.equal(routingNodeLookup(broken), undefined);
  };
  const diagnostic = (phase, code, id) => ({ name: 'AnchorLayeredPhaseError', code,
    diagnostic: { phase, invariant: code, entityIds: [id], detail: '' } });
  port.nodeId = 'wrong';
  source.y = NaN;
  port.side = 'WEST';
  reject(diagnostic('proper', 'invalid-port', port.id));
  port.nodeId = source.id;
  reject(diagnostic('p4', 'invalid-coordinate', source.id));
  source.y = 0;
  reject(diagnostic('p5', 'edge-crosses-wrong-boundary', broken.edges[0].id));
  assert.equal(checks, 0);
  port.side = 'EAST';
  reject({ name: 'AbortError' });
  assert.equal(checks, 1);
  const failure = new Error('interrupted', { cause: new Error('stage') });
  const interrupt = { get aborted() { throw failure; } };
  assert.throws(() => withRoutingNodes(broken, () => routeEdges(broken, { signal: interrupt })), e => e === failure);
  assert.equal(routingNodeLookup(broken), undefined);
  assert.deepEqual(routeEdges(broken), routeEdges(graph));
});

test('Anchor private P5 agrees with full phase evidence and is independent of request order', async () => {
  const raw = input(name => name), before = structuredClone(raw), phases = [];
  const observed = await layoutGraph(raw, { profile: 'anchor', onPhase(graph) {
    if (graph.phase === 'p4' || graph.phase === 'p5') phases.push(graph);
  } });
  assert.deepEqual(phases.map(graph => graph.phase), ['p4', 'p5']);
  assert.ok(phases[1].phaseData.events.length);
  assert.equal(routingNodeLookup(phases[0]), undefined);
  assert.deepEqual(await layoutGraph({ ...raw, nodes: raw.nodes.toReversed() }, { profile: 'anchor' }), observed);
  assert.deepEqual(raw, before);
});
