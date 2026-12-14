import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';
import { orientGraph } from '../../src/layout/anchor_layered/p1_orientation.js';
import { assignLayers } from '../../src/layout/anchor_layered/p2_layering.js';
import { buildLayoutProperGraph, isPrivateExpansion } from '../../src/layout/anchor_layered/proper_graph.js';
import { validateProperGraph, validateSweepInput } from '../../src/layout/anchor_layered/validate_proper.js';
import { createOrderIndex, createSweepIndex } from '../../src/layout/anchor_layered/sweep_index.js';
import { withRoutingNodes, routingNodeLookup } from '../../src/layout/anchor_layered/routing_nodes.js';
import { orderLayers } from '../../src/layout/anchor_layered/p3_ordering.js';

function fan(suffix = '') {
  const nodes = ['a', 'b', 'c'].map((id, i) => ({ id: id + suffix, width: 40, height: 20,
    ports: [{ id: id + suffix, side: i ? 'WEST' : 'EAST', x: i ? 0 : 40, y: 10 }] }));
  nodes[0].ports.push({ id: 'spare', side: 'WEST', x: 0, y: 15 });
  const edges = ['b', 'c'].map(id => ({ id, physicalNetId: 'fan', minimumLength: 3,
    sourcePortId: 'a' + suffix, targetPortId: id + suffix }));
  return { nodes, edges };
}

function expanded(suffix) {
  const options = { observe: false };
  const ranked = assignLayers(orientGraph(createCanonicalGraph(fan(suffix))), options);
  return buildLayoutProperGraph(ranked, options);
}

test('only private ordering reuses the fully verified node and port ordinals', () => {
  const graph = expanded('x'.repeat(16384));
  assert.ok(isPrivateExpansion(graph));
  const { byId, ...expected } = createSweepIndex(graph, 1);
  const slots = validateSweepInput(graph);
  for (const table of [slots.byId, slots.ports]) {
    assert.ok(Object.isFrozen(table));
    for (const op of ['set', 'delete', 'clear']) assert.equal(table[op], undefined);
    assert.equal(table.get('missing'), undefined);
  }
  const same = { ...graph, nodes: graph.nodes.map(node => ({ ...node, ports: node.ports.map(port => ({ ...port })) })) };
  const reversed = { ...same, nodes: same.nodes.toReversed() };
  const reordered = { ...same, nodes: same.nodes.map((node, i) => i ? node : { ...node, ports: node.ports.toReversed() }) };
  for (const copy of [same, reversed, reordered, same]) {
    const changed = validateSweepInput(copy);
    assert.equal(changed.byId.get(copy.nodes[0].id), 0);
    assert.equal(changed.ports.get(copy.nodes[0].ports[0].id), 0);
    assert.equal(slots.byId.get(graph.nodes[0].id), 0);
    assert.equal(slots.ports.get(graph.nodes[0].ports[0].id), 0);
    // Same segment identity, but the latest submission can have a different order.
    const index = withRoutingNodes(graph, () => {
      const current = createOrderIndex(graph, false);
      assert.equal(routingNodeLookup(graph).get(graph.nodes[0].id), graph.nodes[0]);
      return current;
    });
    assert.equal(routingNodeLookup(graph), undefined);
    const { byId: lookup, ...actual } = index;
    assert.deepEqual(actual, expected);
    assert.ok(Object.isFrozen(lookup));
    for (const node of graph.nodes) assert.equal(lookup.get(node.id), byId.get(node.id));
  }
  for (const direct of [createSweepIndex(graph), createOrderIndex(graph, true), createOrderIndex(same, false)]) {
    direct.byId.clear();
    assert.equal(slots.byId.size, graph.nodes.length);
    assert.equal(createOrderIndex(graph, false).byId.get(graph.nodes[0].id), 0);
  }
  assert.equal(validateProperGraph(graph), graph);
});

test('same-array replay checks lineage before port sides and preserves getter errors and cancellation', () => {
  const original = expanded(), copy = Object.freeze(structuredClone(original));
  assert.equal(isPrivateExpansion(copy), false);
  createOrderIndex(copy, false);
  const failure = new Error('side', { cause: new Error('pin') });
  let reads = 0;
  Object.defineProperty(copy.nodes[0].ports[0], 'side', { get() { reads++; throw failure; } });
  const edge = copy.edges[0], net = edge.physicalNetId;
  edge.physicalNetId = 'foreign';
  assert.throws(() => orderLayers(copy, { observe: false }), { code: 'broken-lineage',
    diagnostic: { phase: 'proper', invariant: 'broken-lineage', entityIds: [edge.logicalEdgeId], detail: '' } });
  assert.equal(reads, 0);
  edge.physicalNetId = net;
  assert.throws(() => orderLayers(copy, { observe: false }), error => error === failure);
  assert.equal(reads, 1);
  const bad = structuredClone(original), first = bad.nodes[0].ports[0];
  first.side = 'NORTH';
  assert.throws(() => orderLayers(bad, { observe: false }), { code: 'unsupported-flat-port-side',
    diagnostic: { phase: 'p3', invariant: 'unsupported-flat-port-side', entityIds: [first.id], detail: '' } });
  const result = orderLayers(original, { observe: false });
  assert.throws(() => orderLayers(original, { observe: false, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.deepEqual(orderLayers(original, { observe: false }), result);
});

// Keep probe counters and the instrumented module cache local to the child.
async function exercise(fan) {
  const { default: assert } = await import('node:assert/strict');
  const probe = await import('./tools/anchor_layout_probe.mjs');
  probe.reset();
  const checks = globalThis.checkedPhases = [];
  const hooks = probe.install({ phases: new Set(), enter() {}, leave() {},
    instrument(url, source) {
      if (!url.endsWith('/validate_proper.js')) return source;
      const start = 'function checkedIndexes(graph, previousSegments) {';
      assert.equal(source.split(start).length, 2);
      return source.replace(start, start + 'globalThis.checkedPhases.push(graph.phase);');
    }
  });
  const { layoutGraph } = await import('./src/layout/anchor_layered/anchor.js');
  hooks.deregister();
  const input = fan();
  for (const orderGroups of [[], ['b', 'c'].map(nodeId => ({ nodeId, membershipKey: 'same' }))]) {
    const run = async observe => {
      const sample = probe.reset();
      checks.length = 0;
      const result = await layoutGraph(input, { orderGroups, onPhase: observe ? () => {} : undefined });
      assert.equal(sample.calls.validateMergeInput, 1);
      assert.equal(sample.calls.validateProperGraph, checks.length);
      assert.equal(checks.filter(phase => phase === 'proper').length, orderGroups.length ? 3 : 2);
      return { result, phases: checks.slice(), sweeps: sample.sweeps };
    };
    assert.deepEqual(await run(false), await run(true));
  }
}

test('private P3 validation counts stay distinct from merge checks in both ordering passes', () => {
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', 'await (' + exercise + ')(' + fan + ')'],
    { timeout: 30000, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
});
