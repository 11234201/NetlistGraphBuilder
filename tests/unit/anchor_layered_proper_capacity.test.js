import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { addNodeSlot, addSegmentSlot } from '../../src/layout/anchor_layered/proper_index.js';
import { IdMap } from '../../src/layout/anchor_layered/id_map.js';

test('expanded index writers leave short maps native and promote long IDs without losing ordinals', () => {
  for (const add of [addNodeSlot, addSegmentSlot]) {
    const table = new Map(), id = 'x'.repeat(16384);
    assert.equal(add(table, 'short', 0), table);
    const long = add(table, id, 1);
    assert.ok(long instanceof IdMap);
    assert.deepEqual([...long], [['short', 0], [id, 1]]);
  }
});

// Use the real validation entry points with one ID per page. Only the two
// expanded writers are wrapped, in a child with its own ESM cache.
async function exercise() {
  const { default: assert } = await import('node:assert/strict');
  const { registerHooks } = await import('node:module');
  const hooks = registerHooks({ load(url, context, next) {
    const file = next(url, context);
    if (!url.endsWith('/proper_index.js')) return file;
    const binding = "import { createSlotWriter } from './port_index.js';";
    return { ...file, source: String(file.source).replace(binding, `
      import { createSlotWriter as make } from './port_index.js';
      function createSlotWriter(kind) {
        const put = make(kind);
        return (table, id, value) => {
          const next = put(table, id, value, 1);
          if (table !== next && next.size === 2) globalThis.promotion?.(kind);
          return next;
        };
      }`) };
  } });
  const { validateProperGraph, validateSweepInput } = await import('./src/layout/anchor_layered/validate_proper.js');
  const { layoutGraph } = await import('./src/layout/anchor_layered/anchor.js');
  hooks.deregister();

  const capacity = kind => ({ name: 'RangeError', code: 'layout.' + kind + '-index-capacity',
    diagnostic: { [kind + 'Count']: 512, pages: 512 } });
  const duplicate = (kind, id) => ({ name: 'AnchorLayeredPhaseError', code: 'duplicate-' + kind,
    diagnostic: { phase: 'proper', invariant: 'duplicate-' + kind, entityIds: [id], detail: '' } });
  const nodes = Array.from({ length: 512 }, (_, i) => ({ id: 'n' + i, layer: 0, ports: [] }));
  const isolated = { nodes, layers: [{ index: 0, nodeIds: nodes.map(n => n.id) }], edges: [], logicalEdges: [], chains: [] };
  const original = validateSweepInput(isolated).byId;
  nodes.push(nodes[0]);
  assert.throws(() => validateProperGraph(isolated), duplicate('node', 'n0'));
  nodes[512] = { id: 'extra', ports: [] };
  assert.throws(() => validateProperGraph(isolated), capacity('node'));
  nodes.pop();
  nodes.reverse();
  assert.equal(validateSweepInput(isolated).byId.get('n0'), 511);
  assert.equal(original.get('n0'), 0);

  const pair = { sourcePortId: 's:p', targetPortId: 't:p', sourceNodeId: 's', targetNodeId: 't' };
  const logicalEdges = Array.from({ length: 512 }, (_, i) => ({ ...pair, id: 'e' + i }));
  const edges = logicalEdges.map(({ id }) => ({ ...pair, id: 'seg:' + id, logicalEdgeId: id, lineage: [id] }));
  const parallel = {
    nodes: ['s', 't'].map((id, layer) => ({ id, layer, ports: [{ id: id + ':p', nodeId: id }] })),
    layers: ['s', 't'].map((id, index) => ({ index, nodeIds: [id] })),
    logicalEdges, edges, chains: edges.map(e => ({ logicalEdgeId: e.logicalEdgeId, segmentIds: [e.id], dummyNodeIds: [] }))
  };
  validateProperGraph(parallel);
  edges.push(edges[0]);
  assert.throws(() => validateProperGraph(parallel), duplicate('segment', 'seg:e0'));
  edges[512] = { id: 'extra' };
  assert.throws(() => validateProperGraph(parallel), capacity('segment'));
  edges.pop();
  edges.reverse();
  validateProperGraph(parallel);
  logicalEdges.push({ ...pair, id: 'unused' });
  assert.throws(() => validateProperGraph(parallel), { code: 'uncovered-lineage' });

  const input = {
    nodes: ['s', 't'].map(id => ({ id, width: 40, height: 20,
      ports: [{ id: id + ':p', side: id === 's' ? 'EAST' : 'WEST', x: id === 's' ? 40 : 0, y: 10 }] })),
    edges: [{ id: 'e', physicalNetId: 'n', sourcePortId: 's:p', targetPortId: 't:p', minimumLength: 3 }]
  };
  const expected = await layoutGraph(input);
  for (const role of ['node', 'segment']) {
    const controller = new AbortController();
    globalThis.promotion = kind => { if (kind === role) controller.abort(); };
    await assert.rejects(layoutGraph(input, { signal: controller.signal }), { name: 'AbortError' });
    assert.ok(controller.signal.aborted);
    delete globalThis.promotion;
    assert.deepEqual(await layoutGraph({ ...input, nodes: input.nodes.toReversed() }), expected);
  }
}

test('proper validation preserves diagnostics, cache isolation and cancellation across node and segment pages', () => {
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', 'await (' + exercise + ')()'],
    { timeout: 30000, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
});
