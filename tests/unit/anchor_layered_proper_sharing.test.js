import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';
import { orientGraph } from '../../src/layout/anchor_layered/p1_orientation.js';
import { assignLayers } from '../../src/layout/anchor_layered/p2_layering.js';
import { buildProperGraph, buildLayoutProperGraph, isProperSnapshot } from '../../src/layout/anchor_layered/proper_graph.js';

function independent(assert, graph) {
  const nodes = graph.nodes.filter(node => node.kind === 'long_edge');
  const ports = nodes.flatMap(node => node.ports);
  assert.ok(nodes.length > 1);
  assert.equal(new Set(nodes.map(n => n.margins)).size, nodes.length);
  assert.equal(new Set(ports.map(p => p.anchor)).size, ports.length);
  const owners = [...nodes, ...ports, ...graph.logicalEdges];
  assert.equal(new Set(owners.map(o => o.lineage)).size, owners.length);
}

test('only private expansion shares frozen dummy leaves, preserving inversion, sign and lineage', () => {
  const id = 'path/"层级';
  const input = {
    nodes: ['s', 't'].map((name, i) => ({ id: name, width: 40, height: 20,
      ports: [{ id: name, side: i ? 'EAST' : 'WEST', x: i * 40, y: 10 }] })),
    edges: [{ id, physicalNetId: 'fan', sourcePortId: 's', targetPortId: 't', minimumLength: 4, thickness: -0 }]
  };
  const options = { observe: false };
  const ranked = assignLayers(orientGraph(createCanonicalGraph(input)), options);
  const before = structuredClone(ranked);
  const expected = buildProperGraph(ranked);
  const direct = buildProperGraph(ranked, options);
  const shared = buildLayoutProperGraph(ranked, options);
  assert.deepEqual(shared, expected);
  assert.deepEqual(direct, expected);
  independent(assert, structuredClone(direct));
  assert.ok(isProperSnapshot(shared));
  const nodes = shared.nodes.filter(n => n.kind === 'long_edge');
  assert.deepEqual(nodes.map(n => n.dummyRole), ['source_inverted', 'span', 'span', 'span', 'target_inverted']);
  assert.equal(nodes[1].height, -0);
  assert.equal(nodes[1].ports[0].y, -0);
  for (const node of nodes) {
    assert.equal(node.margins, nodes[0].margins);
    assert.equal(node.lineage, ranked.edges[0].lineage);
    for (const port of node.ports) {
      assert.equal(port.nodeId, node.id);
      assert.equal(port.lineage, node.lineage);
      assert.equal(port.anchor, nodes[0].ports[0].anchor);
      assert.ok([node, node.ports, node.margins, node.lineage, port, port.anchor].every(Object.isFrozen));
    }
  }
  assert.deepEqual(ranked, before);
  const replace = lineage => ({ ...ranked, edges: Object.freeze([Object.freeze({ ...ranked.edges[0], lineage })]) });
  const extra = replace(Object.freeze(Object.assign([id], { extra: 'private' })));
  assert.deepEqual(buildLayoutProperGraph(extra, options), buildProperGraph(extra));
  const broken = replace(Object.freeze(['other']));
  const failure = new Error('inaccessible lineage', { cause: new Error('replay') });
  const guarded = Object.freeze({ ...ranked.edges[0], get lineage() { throw failure; } });
  for (const build of [buildProperGraph, buildLayoutProperGraph]) {
    assert.throws(() => build({ ...ranked, edges: Object.freeze([guarded]) }, options), error => error === failure);
    assert.throws(() => build(broken, options), { code: 'broken-lineage',
      diagnostic: { phase: 'proper', invariant: 'broken-lineage', entityIds: [id], detail: '' } });
    assert.throws(() => build(ranked, { ...options, signal: AbortSignal.abort() }), { name: 'AbortError' });
  }
});

// Use the measurement hooks in a fresh process to inspect the actual private
// expansion without opting into onPhase or polluting the test runner's cache.
async function exercise(independent) {
  const { default: assert } = await import('node:assert/strict');
  const probe = await import('./tools/anchor_layout_probe.mjs');
  const { createDetails, instrumentDetails } = await import('./tools/anchor_1m_details.mjs');
  const snapshots = [], steps = [];
  const details = globalThis.__anchor1mDetails = createDetails(undefined, {
    onStage(name, row) { if (name === 'buildProperGraph') steps.push(row.step); }
  });
  probe.reset();
  const hooks = probe.install({
    phases: new Set(), enter() {},
    instrument(url, raw) { return url.endsWith('/proper_graph.js') ? instrumentDetails(url, raw) : raw; },
    leave(name, graph) { if (name === 'buildProperGraph') snapshots.push(graph); }
  });
  const { layoutGraph } = await import('./src/layout/anchor_layered/index.js');
  hooks.deregister();
  const { canonicalFromSpec } = await import('./tests/helpers/elk_quality_cases.js');
  const input = canonicalFromSpec({
    nodes: ['a', 'b', 'c', 'x', 'y'].map(id => ({ id, width: 40, height: 30 })),
    edges: ['b', 'c', 'y'].map(target => ({ id: target, source: target === 'y' ? 'x' : 'a', target, physicalNet: 'n' }))
  });
  for (const edge of input.edges) edge.minimumLength = 3;
  const before = structuredClone(input), profile = 'anchor', controller = new AbortController();
  await assert.rejects(layoutGraph(input, { profile, signal: controller.signal,
    yieldControl() { if (snapshots.length) controller.abort(); } }), { name: 'AbortError' });
  assert.equal(snapshots.length, 1);
  const first = graph => graph.nodes.find(n => n.kind === 'long_edge');
  const aborted = first(snapshots.pop());
  const sample = probe.reset(), progress = [];
  details.reset();
  steps.length = 0;
  const result = await layoutGraph(input, { profile, onProgress: row => progress.push(row.stage) });
  assert.ok(progress.includes('P3'));
  assert.equal(sample.calls.buildProperGraph, 2);
  assert.equal(details.snapshot().proper.components, 2);
  const stages = ['expected', 'built', 'sorted', 'validated'];
  assert.deepEqual(steps, [...stages, ...stages]);
  const privatePhases = snapshots.splice(0);
  const roots = [aborted, ...privatePhases.map(first)];
  assert.equal(new Set(roots.map(n => n.margins)).size, 3);
  assert.equal(new Set(roots.map(n => n.ports[0].anchor)).size, 3);
  for (const graph of privatePhases) for (const chain of graph.chains) {
    const owner = graph.logicalEdges.find(e => e.id === chain.logicalEdgeId);
    for (const id of chain.dummyNodeIds) {
      const node = graph.nodes.find(n => n.id === id);
      assert.equal(node.lineage, owner.lineage);
      assert.equal(node.margins, first(graph).margins);
      assert.ok(node.ports.every(p => p.anchor === first(graph).ports[0].anchor && p.lineage === owner.lineage));
    }
  }
  const observed = [];
  assert.deepEqual(await layoutGraph(input, { profile, onPhase(graph) {
    if (graph.phase === 'proper') observed.push(graph);
  } }), result);
  assert.deepEqual(observed, privatePhases);
  assert.equal(observed.length, 2);
  for (const graph of observed) {
    assert.equal(graph, snapshots.shift());
    independent(assert, structuredClone(graph));
  }
  assert.ok(Object.isFrozen(result));
  assert.equal(result.nodes.some(n => n.kind === 'long_edge'), false);
  assert.deepEqual(result.edges.map(e => e.lineage), input.edges.map(e => [e.id]));
  const single = { nodes: input.nodes.slice(-2), edges: input.edges.slice(-1) };
  for (const profile of ['baseline', 'h08']) {
    await layoutGraph(single, { profile });
    independent(assert, snapshots.shift());
  }
  const permuted = { nodes: input.nodes.toReversed(), edges: input.edges.toReversed() };
  assert.deepEqual(await layoutGraph(permuted, { profile: 'anchor-layered' }), result);
  assert.ok(snapshots.every(graph => first(graph).lineage === graph.logicalEdges[0].lineage));
  assert.deepEqual(input, before);
  assert.equal(Object.isFrozen(input.edges[0]), false);
}

test('private expansion preserves probe counts, component isolation, recovery and observed geometry', () => {
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', 'await (' + exercise + ')(' + independent + ')'],
    { timeout: 30000, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
});
