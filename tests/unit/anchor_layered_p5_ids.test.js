import assert from 'node:assert/strict';
import test from 'node:test';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';
import { buildProperGraph } from '../../src/layout/anchor_layered/proper_graph.js';
import { createRoutingBoundaries } from '../../src/layout/anchor_layered/routing_segments.js';
import { measureLayerAlignment } from '../../src/layout/anchor_layered/layer_alignment.js';
import { routeEdges } from '../../src/layout/anchor_layered/p5_routing.js';
import { restoreLogicalEdges } from '../../src/layout/anchor_layered/restore_edges.js';
import { validateRoutes } from '../../src/layout/anchor_layered/validate_routes.js';
import { IdMap } from '../../src/layout/anchor_layered/id_map.js';

// Keep lexical order under expansion, including generated dummy and segment
// IDs. Most names share the last 64 code units, ez has its own suffix.
const prefix = 'm'.repeat(16_318), shared = 'x'.repeat(64), unique = 'y'.repeat(64);
const longId = id => id.startsWith('0') ? id : prefix + id + (id === 'ez' ? unique : shared);

function shorten(value) {
  if (typeof value === 'string') return value.replaceAll(prefix, '').replaceAll(shared, '').replaceAll(unique, '');
  if (Array.isArray(value)) return value.map(shorten);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, shorten(item)]));
}

// Fix P4 geometry so that ea/eb use two names at one anchor, ec/ed force
// a critical split, and ez is a reversed logical edge through a dummy.
function fixture(id = name => name) {
  const rows = [
    ['na', 0, 60, 'pa', 'pb'], ['nb', 1, 0, 'pc'], ['nc', 1, 120, 'pd'],
    ['nd', 0, 220, 'pe'], ['ng', 1, 220, 'ph'], ['nf', 0, 300, 'pg'], ['ne', 1, 300, 'pf'],
    ['0h', 0, 400, '0i'], ['ni', 2, 520, 'pj']
  ];
  const nodes = rows.map(([name, layer, , ...ports]) => ({
    id: id(name), width: 40, height: 40, ports: ports.map(port => ({
      id: id(port), side: layer === 0 ? 'EAST' : 'WEST', x: layer === 0 ? 40 : 0, y: 20
    }))
  }));
  const edges = [
    ['ea', 'wa', 'pa', 'pc'], ['eb', 'wa', 'pb', 'pd'],
    ['ec', 'wc', 'pe', 'pf'], ['ed', 'wd', 'pg', 'ph'], ['ez', 'wz', 'pj', '0i']
  ].map(([edge, net, from, to]) => ({
    id: id(edge), physicalNetId: id(net), sourcePortId: id(from), targetPortId: id(to)
  }));
  const canonical = createCanonicalGraph({ nodes, edges });
  const positions = new Map(rows.map(([name, layer, y]) => [id(name), { layer, y }]));
  const layers = [0, 1, 2].map(index => ({
    index, nodeIds: rows.filter(row => row[1] === index).map(row => id(row[0]))
  }));
  const proper = buildProperGraph({ ...canonical, layers, phaseData: { objectiveWeightedSpan: 6 },
    nodes: canonical.nodes.map(node => ({ ...node, ...positions.get(node.id) })),
    edges: canonical.edges.map(edge => edge.id !== id('ez') ? edge : {
      ...edge, reversed: true, sourceNodeId: edge.targetNodeId, targetNodeId: edge.sourceNodeId,
      sourcePortId: edge.targetPortId, targetPortId: edge.sourcePortId
    })
  });
  const dummy = proper.nodes.find(node => node.kind === 'long_edge');
  layers[1].nodeIds.push(dummy.id);
  return { ...proper, phase: 'p4', layers, nodes: proper.nodes.map(node => ({
    ...node, y: node === dummy ? 470 : node.y, order: layers[node.layer].nodeIds.indexOf(node.id)
  })) };
}

test('boundary port indexes keep the original array extent and exact keys across a long-ID collision', () => {
  for (const compact of [false, true]) {
    const ids = ['short', 's'.repeat(16383), longId('pa'), longId('pb')];
    let reads = 0;
    const ports = ids.map(id => ({ get id() {
      reads++;
      ports.push({ get id() { throw new Error('read past initial port count'); } });
      return id;
    } }));
    ports.unshift(undefined);
    delete ports[0];
    const graph = { nodes: [{ id: 'n', ports }], layers: [], edges: [] };
    const index = createRoutingBoundaries(graph, { compact }).ports;
    assert.ok(index instanceof (compact ? IdMap : Map));
    assert.deepEqual([...index.keys()], ids);
    ids.forEach((id, i) => assert.equal(index.get(id), ports[i + 1]));
    assert.equal(reads, ids.length);
  }
});

test('P5 long IDs preserve public indexes, alias membership, critical splits and first junction ownership', () => {
  const input = fixture(longId);
  const { nodes, ports } = createRoutingBoundaries(input, { physicalAnchors: true });
  const { offsets } = measureLayerAlignment(input);
  for (const index of [nodes, ports, offsets]) assert.ok(index instanceof Map);
  assert.deepEqual([...nodes.values()], input.nodes);
  assert.deepEqual([...ports.values()], input.nodes.flatMap(node => node.ports));
  assert.deepEqual([...offsets.keys()], input.layers.flatMap(layer => layer.nodeIds));

  const routed = routeEdges(input, { physicalAnchors: true });
  const event = stage => routed.phaseData.events.find(item => item.sourceLayerIndex === 0 && item.stage === stage);
  const first = event('dependencies');
  assert.deepEqual(first.physicalAnchorAliases, { groupCount: 1, linkCount: 1 });
  assert.deepEqual(first.segments[0].ports, ['pa', 'pb', 'pc', 'pd'].map(longId));
  assert.deepEqual(first.dependencies.map(arc => arc.type), ['CRITICAL', 'CRITICAL']);
  assert.equal(event('after-critical').splits.length, 1);
  assert.equal(event('routed').slotCount, 3);
  assert.ok(Object.isFrozen(first.segments[0].edgeIds));
  const owners = routed.edges.filter(edge => edge.junctionPoints.length);
  assert.deepEqual(owners.map(edge => edge.logicalEdgeId), [longId('ea')]);
  assert.deepEqual(owners[0].junctionPoints, [{ x: 50, y: 80 }]);
  const restored = restoreLogicalEdges(routed, { translate: false });
  validateRoutes(restored);
  const reversed = restored.edges.find(edge => edge.id === longId('ez'));
  assert.equal(reversed.reversed, true);
  assert.deepEqual([reversed.sourcePortId, reversed.targetPortId], [longId('pj'), '0i']);
  assert.deepEqual([reversed.points[0], reversed.points.at(-1)], [{ x: 140, y: 540 }, { x: 40, y: 420 }]);
  assert.deepEqual(restored.edges.filter(edge => edge.junctionPoints.length).map(edge => edge.id), [longId('ea')]);
});

test('P5 compact and observed long-key routes match short IDs before and after logical restoration', () => {
  const short = fixture(), input = fixture(longId), before = structuredClone(input);
  for (const physicalAnchors of [true, false]) {
    const reference = routeEdges(short, { physicalAnchors });
    const original = restoreLogicalEdges(reference);
    const observed = routeEdges(input, { physicalAnchors });
    assert.deepEqual(shorten(observed), { ...reference, inputDigest: input.inputDigest });
    for (const observe of [true, false]) {
      const options = { physicalAnchors, observe };
      const expected = observe ? observed : { ...observed, phaseData: { events: [] } };
      const permuted = { ...input, nodes: input.nodes.toReversed(), edges: input.edges.toReversed() };
      const routed = routeEdges(permuted, options);
      assert.deepEqual(routed, { ...expected, nodes: expected.nodes.toReversed(), edges: expected.edges.toReversed() });
      const restored = restoreLogicalEdges(routed);
      assert.deepEqual(shorten(restored), { ...original, inputDigest: input.inputDigest, nodes: original.nodes.toReversed() });
    }
  }
  assert.deepEqual(input, before);
});

test('P5 long-key failures retain the original segment, port and logical IDs', () => {
  const input = fixture(longId);
  const corrupt = (id, patch) => ({ ...input, nodes: input.nodes.map(node => ({ ...node,
    ports: node.ports.map(port => port.id === longId(id) ? { ...port, ...patch } : port)
  })) });
  const diagnostic = (phase, code, id) => ({ name: 'AnchorLayeredPhaseError', code,
    diagnostic: { phase, invariant: code, entityIds: [id], detail: '' } });
  const segment = input.edges.find(edge => edge.logicalEdgeId === longId('ea'));
  for (const observe of [true, false]) {
    const options = { physicalAnchors: true, observe };
    assert.throws(() => routeEdges(corrupt('pc', { side: 'EAST' }), options),
      diagnostic('p5', 'edge-crosses-wrong-boundary', segment.id));
    assert.throws(() => routeEdges(corrupt('pb', { x: NaN }), options),
      diagnostic('p5', 'invalid-measured-anchor', longId('pb')));
    assert.throws(() => routeEdges(input, { ...options, signal: AbortSignal.abort() }), { name: 'AbortError' });
    const routed = routeEdges(input, options);
    const missing = routed.chains.find(chain => chain.logicalEdgeId === longId('ez')).segmentIds[1];
    assert.throws(() => restoreLogicalEdges({ ...routed, edges: routed.edges.filter(edge => edge.id !== missing) }),
      diagnostic('restore', 'missing-chain-segment', longId('ez')));
  }
});
