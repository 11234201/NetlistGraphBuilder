import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import * as sweep from '../../src/layout/anchor_layered/group_sweep.js';
import * as candidates from '../../src/layout/anchor_layered/order_group_candidates.js';
import {forecastOrderGroupBands} from '../../src/layout/anchor_layered/order_group_bands.js';
import {scoreOrderGroups} from '../../src/layout/anchor_layered/order_group_score.js';
import {splitImplicitEndpoints} from '../../src/layout/anchor_layered/implicit_endpoints.js';
import {createCanonicalGraph} from '../../src/layout/anchor_layered/ir.js';
import {freezeRecord} from '../../src/layout/anchor_layered/protocol.js';
import {inputDigest} from '../../src/layout/anchor_layered/input_digest.js';
import * as researchSweep from '../../tools/research/elk_phase_oracle/group_sweep.mjs';
import * as researchCandidates from '../../tools/research/elk_phase_oracle/order_group_candidates.mjs';
import {forecastOrderGroupBands as researchBands} from '../../tools/research/elk_phase_oracle/order_group_bands.mjs';
import {scoreOrderGroups as researchScore} from '../../tools/research/elk_phase_oracle/order_group_score.mjs';
import {splitImplicitEndpoints as researchEndpoints} from '../../tools/research/elk_phase_oracle/probe_alias_key.mjs';

test('static group and implicit endpoint modules are the unique research implementations', () => {
  for (const name of ['createGroupSweepContext', 'cohereBandIds', 'cohereLayoutUnits'])
    assert.equal(researchSweep[name], sweep[name]);
  for (const name of ['buildOrderGroupCandidates', 'selectOrderGroupCandidate'])
    assert.equal(researchCandidates[name], candidates[name]);
  assert.equal(researchBands, forecastOrderGroupBands);
  assert.equal(researchScore, scoreOrderGroups);
  assert.equal(researchEndpoints, splitImplicitEndpoints);
});

test('static group and endpoint failures retain owning phase diagnostics', () => {
  assert.throws(() => scoreOrderGroups([{index: 0, nodeIds: ['a', 'a']}], []), error =>
    error.diagnostic?.phase === 'p3' && /duplicate ordered node/.test(error.diagnostic.detail));
  const graph = {nodes: [{id: 'a', ports: []}], edges: [{id: 'edge', sourcePortId: 'missing'}]};
  const before = structuredClone(graph);
  assert.throws(() => splitImplicitEndpoints(graph), error =>
    error.diagnostic?.phase === 'adapter' && error.diagnostic.invariant === 'missing-endpoint-port');
  assert.deepEqual(graph, before);
});

const port = id => ({ id, side: 'EAST', x: 20, y: 5 });
const node = (id, ...ids) => ({ id, width: 20, height: 10, ports: ids.map(port) });
const edge = (id, sourcePortId, targetPortId) => ({ id, physicalNetId: 'fan', sourcePortId, targetPortId });
const failure = (phase, invariant, id) => ({
  name: 'AnchorLayeredPhaseError', code: invariant, diagnostic: { phase, invariant, entityIds: [id], detail: '' }
});

test('declared endpoints share all records but missing pins still fail in adapter input order', () => {
  const source = 'a::b::virtual:source', target = '["b","virtual","target"]';
  const graph = freezeRecord({ nodes: [node('a', source), node('b', target)], edges: [edge('ok', source, target)] });
  const split = splitImplicitEndpoints(graph);
  assert.equal(split.nodes, graph.nodes);
  assert.equal(split.edges, graph.edges);
  assert.deepEqual(createCanonicalGraph(split), createCanonicalGraph(graph));
  assert.throws(() => splitImplicitEndpoints({ ...graph,
    edges: [edge('z', source, 'missing'), edge('a', 'unknown', target)] }),
    failure('adapter', 'missing-endpoint-port', 'z'));
});

test('implicit endpoints copy only affected records and preserve separate fanout and self-loop identities', () => {
  const id = 'a::"路径', source = id + '::virtual:source', target = id + '::virtual:target';
  const graph = freezeRecord({
    nodes: [node(id, 'left', source, 'right', target), node('b', 'b::virtual:target', 'b::virtual:source'),
      node('c', 'in'), node('unused', 'unused::virtual:source')],
    edges: [edge('loop', source, target), edge('both', source, 'b::virtual:target'), edge('ordinary', 'right', 'in')]
  });
  const split = splitImplicitEndpoints(graph);
  const generated = (owner, role, name) => 'virtual:' + JSON.stringify([owner, role, name]);
  assert.notEqual(split.nodes[0], graph.nodes[0]);
  assert.equal(split.nodes[0].ports[0], graph.nodes[0].ports[0]);
  assert.equal(split.nodes[0].ports[1], graph.nodes[0].ports[2]);
  assert.deepEqual(split.nodes[0].ports.slice(2), [port(generated(id, 'source', 'loop')),
    port(generated(id, 'target', 'loop')), port(generated(id, 'source', 'both'))]);
  assert.deepEqual(split.nodes[1].ports, [port(generated('b', 'target', 'both'))]);
  assert.equal(split.nodes[2], graph.nodes[2]);
  assert.deepEqual(split.nodes[3].ports, []);
  assert.equal(split.edges[2], graph.edges[2]);
  assert.deepEqual(split.edges[1], edge('both', generated(id, 'source', 'both'), generated('b', 'target', 'both')));
  const canonical = createCanonicalGraph(split);
  assert.deepEqual(canonical.selfLoops.map(item => item.id), ['loop']);
  assert.deepEqual(canonical.physicalNets, [{ id: 'fan', edgeIds: ['both', 'loop', 'ordinary'] }]);
});

test('generated endpoints cannot satisfy later references or hide declared ID collisions', () => {
  const generated = 'virtual:["a","source","first"]';
  const graph = freezeRecord({ nodes: [node('a', 'a::virtual:source'), node('b', 'in')],
    edges: [edge('first', 'a::virtual:source', 'in'), edge('next', generated, 'in')] });
  assert.throws(() => splitImplicitEndpoints(graph), failure('adapter', 'missing-endpoint-port', 'next'));
  const collision = { ...graph, nodes: [...graph.nodes, node('c', generated)] };
  assert.throws(() => createCanonicalGraph(splitImplicitEndpoints(collision)), failure('p0', 'duplicate-port-id', generated));
});

test('an opposite-role placeholder is removed but never rebound as the wrong endpoint', () => {
  const graph = { nodes: [node('a', 'a::virtual:target'), node('b', 'unused', 'in')],
    edges: [edge('wrong', 'a::virtual:target', 'in')] };
  delete graph.nodes[1].ports[0];
  const split = splitImplicitEndpoints(freezeRecord(graph));
  assert.deepEqual(split.nodes.map(item => item.ports), [[], [port('in')]]);
  assert.equal(split.edges[0], graph.edges[0]);
  assert.throws(() => createCanonicalGraph(split), failure('p0', 'missing-endpoint-port', 'wrong'));
});

test('duplicate owners keep the last binding without writing into a caller-owned port array', () => {
  const source = 'a::virtual:source';
  const graph = freezeRecord({ nodes: [node('a', source), node('a', 'in')], edges: [edge('e', source, 'in')] });
  const split = splitImplicitEndpoints(graph);
  assert.deepEqual(split.nodes[0].ports, []);
  assert.deepEqual(split.nodes[1].ports, [port('in'), port('virtual:["a","source","e"]')]);
  assert.throws(() => createCanonicalGraph(split), failure('p0', 'duplicate-node-id', 'a'));
  const declaredLast = { ...graph, nodes: [node('a', source), node('b', source, 'in')] };
  const rebound = splitImplicitEndpoints(declaredLast);
  assert.equal(rebound.edges, graph.edges);
  assert.equal(createCanonicalGraph(rebound).selfLoops[0].sourceNodeId, 'b');
});

test('P0 retains chain ordering, merged net order and one duplicate check across normal edges and loops', () => {
  const nodes = ['d', 'c', 'b', 'a'].map(id => node(id, id));
  const graph = freezeRecord({ nodes, orderChains: [['d', 'c'], ['b', 'a']],
    edges: [edge('z', 'a', 'b'), edge('m', 'a', 'a'), edge('a', 'a', 'c'),
      { ...edge('x', 'a', 'd'), physicalNetId: 'another' }] });
  const { phase, phaseData, inputDigest: digest, ...canonical } = createCanonicalGraph(graph);
  assert.deepEqual(canonical.orderChains, [['b', 'a'], ['d', 'c']]);
  assert.deepEqual(canonical.edges.map(item => item.id), ['a', 'x', 'z']);
  assert.deepEqual(canonical.physicalNets, [{ id: 'another', edgeIds: ['x'] }, { id: 'fan', edgeIds: ['a', 'm', 'z'] }]);
  assert.equal(digest, inputDigest(JSON.stringify(canonical)));
  assert.throws(() => createCanonicalGraph({ ...graph, orderChains: [['a', 'b'], ['c', 'a']] }),
    failure('p0', 'invalid-order-chain', 'a'));
  assert.throws(() => createCanonicalGraph({ ...graph, edges: [...graph.edges, edge('m', 'a', 'd')] }),
    failure('p0', 'duplicate-edge-id', 'm'));
  assert.throws(() => createCanonicalGraph({ ...graph, edges: [
    { ...edge('a', 'a', 'a'), weight: 0 }, { ...edge('z', 'a', 'b'), weight: 0 }] }),
    failure('p0', 'invalid-edge-policy', 'z'));
});

test('static group mechanism dependency closure uses only offline relative JavaScript modules', async () => {
  const seen = new Set();
  const inspect = async url => {
    if (seen.has(url.href)) return;
    seen.add(url.href);
    const source = await readFile(url, 'utf8');
    assert.doesNotMatch(source, /\b(?:eval|new Function)\s*\(|\bBuffer\b|data:text\/javascript/);
    for (const match of source.matchAll(/(?:from\s*|import\s*\()\s*['"]([^'"]+)['"]/g)) {
      assert.match(match[1], /^\.\.?\/.+\.js$/);
      await inspect(new URL(match[1], url));
    }
  };
  for (const name of ['group_sweep', 'order_group_candidates', 'implicit_endpoints', 'h08'])
    await inspect(new URL(`../../src/layout/anchor_layered/${name}.js`, import.meta.url));
  assert.ok(seen.size > 10);
});
