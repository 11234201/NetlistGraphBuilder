import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { deserialize } from 'node:v8';

// Each run owns its module cache. Only the small-page run wraps private port
// writes, counting actual transitions to page two at the importing boundary.
async function exercise(tiny) {
  const { default: assert } = await import('node:assert/strict');
  const { registerHooks } = await import('node:module');
  const { serialize } = await import('node:v8');
  const hits = new Map();
  let interrupt;
  globalThis.promoted = name => {
    hits.set(name, (hits.get(name) ?? 0) + 1);
    interrupt?.(name, hits.get(name));
  };
  const hooks = tiny && registerHooks({ load(url, context, next) {
    const file = next(url, context);
    if (!url.includes('/src/layout/anchor_layered/')) return file;
    const source = String(file.source), binding = "import { addPortSlot } from './port_index.js';";
    if (!source.includes(binding)) return file;
    return { ...file, source: source.replace(binding, `
      import { addPortSlot as insertPort } from './port_index.js';
      function addPortSlot(table, id, value, compact = true) {
        const result = insertPort(table, id, value, compact, 1);
        if (result !== table && result.size === 2) globalThis.promoted(import.meta.url.split('/').at(-1));
        return result;
      }`) };
  } });
  const { layoutGraph } = await import('./src/layout/anchor_layered/anchor.js');
  if (hooks) hooks.deregister();
  const { canonicalFromSpec } = await import('./tests/helpers/elk_quality_cases.js');
  const sinks = ['a', 'b', 'c', 'd'];
  const input = canonicalFromSpec({
    nodes: ['s', ...sinks, 'loop'].map(id => ({ id, width: 40, height: 30 })),
    edges: [...sinks.map(target => ({ id: target, source: 's', target, physicalNet: 'fan' })),
      { id: 'loop', source: 'loop', target: 'loop', physicalNet: 'feedback' }]
  });
  // Three branches share a logical endpoint, the fourth only its physical
  // anchor. The independent self-loop exercises a second component.
  const source = input.nodes.find(node => node.id === 's');
  source.ports.push({ ...source.ports[0], id: 'alias' });
  input.edges.find(edge => edge.id === 'd').sourcePortId = 'alias';
  for (const edge of input.edges) if (edge.physicalNetId === 'fan') edge.minimumLength = 3;
  const before = structuredClone(input);

  if (tiny) {
    // P5 endpoints, layer alignment, then logical restoration.
    const controller = new AbortController();
    interrupt = (name, count) => { if (name === 'routing_ports.js' && count === 3) controller.abort(); };
    await assert.rejects(layoutGraph(input, { signal: controller.signal }), { name: 'AbortError' });
    assert.ok(controller.signal.aborted);
    assert.equal(hits.get('routing_ports.js'), 3);
    const failure = new Error('port replacement', { cause: new Error('write rejected') });
    interrupt = name => { if (name === 'hyperedge_merge.js') throw failure; };
    await assert.rejects(layoutGraph(input), error => error === failure);
    interrupt = undefined;
    hits.clear();
  }
  const result = await layoutGraph(input);
  assert.equal(result.phase, 'complete');
  assert.equal(result.phaseData.components.length, 2);
  assert.equal(result.nodes.length, input.nodes.length);
  if (tiny) {
    for (const name of ['validate_proper', 'hyperedge_merge', 'self_loops', 'bk_alignment']) {
      assert.ok(hits.get(name + '.js'), name);
    }
    assert.equal(hits.has('sweep_index.js'), false); // Private P3 uses the verified pages.
    assert.equal(hits.get('routing_ports.js'), 6);
    hits.clear();
  }
  const phases = [];
  const observed = await layoutGraph(input, { onPhase: graph => phases.push(graph) });
  assert.deepEqual(observed, result);
  if (tiny) {
    assert.ok(hits.get('sweep_index.js')); // Observed P3 still builds independent pages.
    assert.equal(hits.has('bk_alignment.js'), false);
    assert.equal(hits.get('routing_ports.js'), 4);
  }
  assert.ok(phases.every(Object.isFrozen));
  assert.ok(phases.some(g => g.phase === 'hyperedge_merge' && g.mergeEquivalences.length > 0));
  assert.ok(phases.some(g => g.phase === 'p4' && g.phaseData.candidates.length === 4));
  assert.ok(phases.some(g => g.phase === 'p5' && g.phaseData.events.some(e => e.physicalAnchorAliases?.linkCount === 1)));
  const identity = e => [e.id, e.physicalNetId, e.sourcePortId, e.targetPortId];
  assert.deepEqual(result.edges.map(identity), input.edges.map(identity));
  const permuted = { nodes: input.nodes.toReversed().map(n => ({ ...n, ports: n.ports.toReversed() })),
    edges: input.edges.toReversed() };
  assert.deepEqual(await layoutGraph(permuted), result);
  assert.deepEqual(input, before);
  assert.equal(Object.isFrozen(source.ports[0]), false);
  process.stdout.write(serialize({ phases, result }));
}

test('one-port pages preserve AnchorLayered phase evidence and restored geometry after cancellation', () => {
  function run(tiny) {
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', 'await (' + exercise + ')(' + tiny + ')'],
      { timeout: 30000 });
    assert.equal(child.status, 0, child.stderr?.toString() || child.error?.message);
    return deserialize(child.stdout);
  }
  assert.deepEqual(run(true), run(false));
});
