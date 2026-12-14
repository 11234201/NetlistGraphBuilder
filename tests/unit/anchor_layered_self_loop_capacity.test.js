import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { freezeRecord } from '../../src/layout/anchor_layered/protocol.js';
import { prepareSelfLoops } from '../../src/layout/anchor_layered/self_loops.js';

function feedback(south = 'south', north = 'north') {
  const port = (id, side, y) => ({ id, side, y, anchor: { y: 0 } });
  return {
    nodes: [{ id: 'a', width: 40, height: 50, margins: { top: 1, right: 2, bottom: 3, left: 4 },
      ports: [port('out', 'EAST', 15), port(south, 'EAST', 35), port('in', 'WEST', 35), port(north, 'WEST', 15)] },
      { id: 'b', ports: [] }],
    selfLoops: [{ id: 'loop', sourceNodeId: 'a', sourcePortId: 'out', targetPortId: 'in' }],
    edges: [], options: { nodeSelfLoopSpacing: 8, edgeEdgeSpacing: 6 }
  };
}

test('self-loop direction counts every intervening port once for either role, even for equal long suffixes', () => {
  const suffix = 'z'.repeat(16384);
  const south = 's' + suffix, north = 'n' + suffix;
  for (const [source, target, via] of [[south, 'other', -9], ['other', south, -9], [south, north, 61],
    [north, 'other', 61], ['unused', 'other', 61]]) {
    const graph = feedback(south, north);
    // Standalone snapshots need not carry segment node IDs. The two
    // identical hits still have the penalty of a single connected port.
    graph.edges.push({ sourcePortId: source, targetPortId: target },
      { sourcePortId: 'other', targetPortId: source });
    const before = structuredClone(graph);
    const result = prepareSelfLoops(freezeRecord(graph));
    assert.deepEqual(result.selfLoopRoutes, [{ edgeId: 'loop', nodeId: 'a',
      bendPoints: [{ x: 50, y: 15 }, { x: 50, y: via }, { x: -12, y: via }, { x: -12, y: 35 }] }]);
    assert.deepEqual(result.nodes[0].margins, { left: 12, right: 10,
      top: via < 0 ? 9 : 1, bottom: via < 0 ? 3 : 11 });
    assert.equal(result.nodes[1], graph.nodes[1]);
    assert.equal(result.nodes[0].ports, graph.nodes[0].ports);
    assert.ok(Object.isFrozen(result.selfLoopRoutes[0].bendPoints));
    assert.deepEqual(graph, before);
    assert.deepEqual(prepareSelfLoops(structuredClone(before)), result);
    const reversed = { ...graph, nodes: graph.nodes.toReversed(), edges: graph.edges.toReversed() };
    const replay = prepareSelfLoops(freezeRecord(reversed));
    assert.deepEqual(replay.selfLoopRoutes, result.selfLoopRoutes);
    assert.deepEqual(replay.nodes.toReversed(), result.nodes);
  }
});

test('edge reads precede node access and cancellation, including sparse inputs and loop-free calls', () => {
  const failure = new Error('endpoint', { cause: new Error('source') });
  const reads = [];
  const edges = Object.freeze([, {
    get sourcePortId() { reads.push('source'); return 'p'; },
    get targetPortId() { reads.push('target'); throw failure; }
  }]);
  const signal = { get aborted() { reads.push('cancel'); return true; } };
  for (const selfLoops of [[], feedback().selfLoops]) {
    const input = Object.freeze({ selfLoops, edges, get nodes() { throw new Error('late node read'); } });
    assert.throws(() => prepareSelfLoops(input, { signal }), error => error === failure);
    assert.deepEqual(reads.splice(0), ['source', 'target']);
  }
  const node = Object.freeze({ id: 'a', get ports() { throw failure; } });
  const input = Object.freeze({ nodes: Object.freeze([node]), selfLoops: feedback().selfLoops, edges: [] });
  assert.throws(() => prepareSelfLoops(input, { signal }), { name: 'AbortError' });
  assert.deepEqual(reads, ['cancel']);
  assert.throws(() => prepareSelfLoops(input), error => error === failure);
  assert.equal(prepareSelfLoops(feedback()).selfLoopRoutes.length, 1);
});

test('a late-bound port ID is evaluated after endpoint reads, even on a frozen node', () => {
  const graph = feedback();
  let name = 'before';
  Object.defineProperty(graph.nodes[0].ports[1], 'id', { get() { return name; } });
  freezeRecord(graph.nodes);
  graph.edges = Object.freeze([{ get sourcePortId() { name = 'after'; return name; }, targetPortId: 'other' }]);
  const result = prepareSelfLoops(Object.freeze(graph));
  assert.equal(result.selfLoopRoutes[0].bendPoints[1].y, -9);
});

// Observe the exact IDs passed to the paged index in an isolated process.
// Four slots per page make the mutable replay cross several real pages.
async function smallTables(feedback) {
  const { default: assert } = await import('node:assert/strict');
  const { registerHooks } = await import('node:module');
  const { freezeRecord } = await import('./src/layout/anchor_layered/protocol.js');
  const hooks = registerHooks({ load(url, context, next) {
    const file = next(url, context);
    if (!url.endsWith('/port_index.js')) return file;
    const source = String(file.source), anchor = 'export function addPortSlot(';
    assert.equal(source.split(anchor).length, 2);
    return { ...file, source: source.replace(anchor, 'function append(') + `
      export function addPortSlot(table, id, value) {
        globalThis.writes.push(id);
        return append(table, id, value, true, 4);
      }
    ` };
  } });
  const { prepareSelfLoops } = await import('./src/layout/anchor_layered/self_loops.js');
  hooks.deregister();
  const writes = globalThis.writes = [], graph = feedback();
  graph.edges = Array.from({ length: 32 }, (_, i) => ({ sourcePortId: 'x' + i, targetPortId: 'y' + i }));
  graph.edges.push({ sourcePortId: 'x', targetPortId: 'south' });
  const live = structuredClone(graph);
  const compact = prepareSelfLoops(freezeRecord(graph));
  assert.equal(compact.selfLoopRoutes[0].bendPoints[1].y, -9);
  assert.deepEqual(writes.splice(0), ['out', 'south', 'in', 'north', 'south']);
  assert.deepEqual(prepareSelfLoops(live), compact);
  assert.ok(writes.length > 4);
  writes.length = 0;
  const empty = prepareSelfLoops(freezeRecord({ ...graph, selfLoops: [] }));
  assert.equal(writes.length, 0);
  assert.deepEqual(empty.selfLoopRoutes, []);
  assert.notEqual(empty.nodes, graph.nodes);
  assert.equal(empty.nodes[0], graph.nodes[0]);
}

test('self-loop membership handles more distinct endpoints than fit in one table', () => {
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval',
    'await (' + smallTables + ')(' + feedback + ')'], { timeout: 30000, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
});
