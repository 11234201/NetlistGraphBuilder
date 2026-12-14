import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

async function exerciseSearch() {
  const { default: assert } = await import('node:assert/strict');
  const { registerHooks } = await import('node:module');
  const { optimizeRanks: reference } = await import('./tests/reference/elk_native/p2_simplex_indexed_state_baseline.js');
  const { createDetails, instrumentDetails } = await import('./tools/anchor_1m_details.mjs');
  const details = globalThis.__anchor1mDetails = createDetails();
  const file = './src/layout/anchor_layered/network_simplex.js';
  const { optimizeRanks: plain } = await import(file);
  const hook = registerHooks({ load(url, context, next) {
    const module = next(url, context);
    if (!url.endsWith('network_simplex.js?audit')) return module;
    const source = instrumentDetails('network_simplex.js', String(module.source))
      .replace('function cutValue(edge) {', 'function cutValue(edge) { globalThis.reads++;')
      .replace('let leaving;', 'let leaving; globalThis.reads = 0;')
      .replace('if (!leaving) break;', 'globalThis.audit(tree, state, leaving, __rank); if (!leaving) break;');
    return { ...module, source: source + '\nexport { createLeavingSearch };' };
  } });
  const { createLeavingSearch, optimizeRanks: probed } = await import(file + '?audit');
  hook.deregister();

  // Force a word's high bit, repeated marks, an obsolete negative, and a
  // removal followed by reinsertion behind the whole unseen suffix.
  const edges = Array.from({ length: 130 }, (_, id) => ({ id }));
  const tree = new Map(edges.slice(0, 128).map(e => [e.id, e]));
  const counts = { leavingReads: 0, leavingScans: 0, leavingWords: 0, leavingRechecks: 0 };
  const scan = createLeavingSearch(tree, edges, 8, counts);
  const negative = new Set([99]);
  let visits = 0, prefix = 0;
  function check() {
    let first;
    for (const edge of tree.values()) {
      prefix++;
      if (negative.has(edge.id)) { first = edge; break; }
    }
    const edge = scan.find(e => { visits++; return negative.has(e.id) ? -1 : -0; });
    assert.equal(edge, first);
    assert.equal(counts.leavingScans, prefix);
    assert.equal(counts.leavingReads, visits);
    return edge;
  }
  function choose(id, replacement) {
    assert.equal(check(), edges[id]);
    tree.delete(id);
    negative.delete(id);
    assert.ok(!tree.has(replacement));
    tree.set(replacement, edges[replacement]);
    scan.touch(edges[replacement]);
  }
  choose(99, 128);
  for (const id of [95, 63, 31, 32, 31]) {
    negative.add(id);
    scan.touch(edges[id]);
  }
  choose(31, 99);
  negative.delete(32);
  scan.touch(edges[32]);
  choose(63, 31);
  negative.add(31);
  negative.add(127);
  choose(95, 63);
  choose(127, 95);
  choose(31, 127);
  assert.equal(check(), undefined);

  let logical, physical;
  globalThis.audit = (tree, state, leaving, row) => {
    physical += globalThis.reads;
    let first;
    for (const edge of tree.values()) {
      logical++;
      if (state.cutValue(edge) < -1e-10) { first = edge; break; }
    }
    assert.equal(leaving, first);
    assert.equal(row.leavingScans, logical);
    assert.equal(row.leavingReads, physical);
  };
  const ids = ['a'], arcs = [];
  function link(id, sourceNodeId, targetNodeId, weight = 1, minimumLength = 1) {
    arcs.push({ id, sourceNodeId, targetNodeId, weight, minimumLength });
  }
  // Alternate a zero and a positive shift. Interleave peeled ordinal holes.
  for (let i = 0; i < 80; i++) {
    const k = 'block/' + String(i).padStart(2, '0'), b = k + 'b', c = k + 'c', d = k + 'd';
    ids.push(b, c, d, k + 'z');
    link(k + '0', 'a', b);
    link(k + '1', b, k + 'z');
    if (i % 2) {
      link(k + '2', b, d, 1, 3); link(k + '3', 'a', c); link(k + '4', c, d, 8);
    } else {
      link(k + '2', c, b); link(k + '3', c, d); link(k + '4', 'a', d, 8);
    }
  }
  function compare(links, thoroughness, indexed) {
    const args = [ids, links, { thoroughness, balanceLayers: true }, [0, 3]];
    const expected = reference(...args);
    const { objectiveWeightedSpan, iterationLimit, pivotCount, zeroShiftCount, negativeCutCount,
      optimal, termination } = expected.evidence;
    const compact = { objectiveWeightedSpan, iterationLimit, pivotCount, zeroShiftCount,
      negativeCutCount, optimal, termination };
    let hash;
    for (const observe of [true, false]) {
      const inputs = observe ? args : [ids.toReversed(), links.toReversed(), ...args.slice(2)];
      const actual = plain(...inputs, { observe });
      assert.deepEqual([...actual.ranks], [...expected.ranks]);
      assert.deepEqual(actual.evidence, observe ? expected.evidence : compact);
      details.reset();
      logical = physical = 0;
      assert.deepEqual(probed(...inputs, { observe }), actual);
      const row = details.latest('p2');
      hash ??= row.decisionSha;
      assert.equal(row.decisionSha, hash);
      assert.equal(row.leavingBytes > 0, indexed);
      if (indexed) {
        assert.ok(row.leavingRechecks > 0 && row.leavingRechecks <= row.leavingReads);
        assert.ok(row.leavingWords >= row.leavingRechecks && physical < logical);
      } else assert.equal(physical, logical);
    }
    return compact;
  }
  assert.equal(compare(arcs, 1, true).termination, 'iteration-limit');
  assert.equal(compare(arcs, 2, true).termination, 'optimal');
  compare(arcs, 7, false);
  compare(arcs.map((e, i) => i ? e : { ...e, weight: 1.5 }), 1, false);
  // Same abort reads across the first pivot, index allocation and later pivots.
  const run = (solve, stop) => {
    let checks = 0;
    const signal = { get aborted() { return ++checks === stop; } };
    const invoke = () => solve(ids, arcs, { thoroughness: 1 }, [], { signal });
    if (stop) assert.throws(invoke, { name: 'AbortError' });
    else invoke();
    return checks;
  };
  const checks = run(reference);
  assert.equal(run(plain), checks);
  for (const stop of [1, 5, Math.floor(checks / 2), checks]) assert.equal(run(plain, stop), stop);
  for (const solve of [plain, probed]) {
    assert.throws(() => solve(['x', 'y'], [], { thoroughness: 1 }), {
      code: 'disconnected-tight-tree',
      diagnostic: { phase: 'p2', invariant: 'disconnected-tight-tree', entityIds: [], detail: '' }
    });
  }
}

test('simplex rechecks changed prefix cuts in live insertion order, with exact logical and physical counts', () => {
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', 'await (' + exerciseSearch + ')()'],
    { cwd: new URL('../../', import.meta.url), encoding: 'utf8', timeout: 30000 });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
});
