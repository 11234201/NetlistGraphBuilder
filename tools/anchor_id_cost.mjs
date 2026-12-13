// node tools/anchor_id_cost.mjs [sample.json ...]
// Optional samples contain {nodes: [...], edges: [...]} arrays of distinct IDs.
// The probe never runs a layout or derives a seed from an input digest.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { ProperIndex, mergeDummyLineage, hasDummyLineage } from '../src/layout/anchor_layered/proper_index.js';
import { compareIds } from '../src/layout/anchor_layered/protocol.js';

const limit = 128, trials = 5, seed = 1212;

function build(keys, previous) {
  const index = new ProperIndex(previous);
  for (const id of keys) {
    if (index.has(id)) throw new Error('Duplicate key');
    index.append(id);
  }
  return index.finish();
}

function measure(ids, order) {
  const cpuUs = {}, wallUs = {};
  function time(key, run) {
    const start = process.cpuUsage(), now = performance.now();
    const result = run();
    wallUs[key] = Math.round((performance.now() - now) * 1000);
    const { user, system } = process.cpuUsage(start);
    cpuUs[key] = user + system;
    return result;
  }
  const raw = time('rawBuild', () => build(ids));
  assert.deepEqual(time('rawLookup', () => order.map(i => raw.get(ids[i]))), order);
  // This is a fixed mix of the two proper_graph.js encodings, not a phase
  // measurement. Record and compare the entire sort trace for both runs.
  const derived = time('derive', () => order.map(i => i % 2
    ? 'dummy:' + JSON.stringify([ids[i], i, 'span'])
    : 'segment:' + JSON.stringify([ids[i], i])));
  const trace = [];
  const sorted = time('sort', () => [...order.keys()].sort((a, b) => {
    const result = compareIds(derived[a], derived[b]);
    trace.push(a, b, result);
    return result;
  }));
  const keys = sorted.map(i => derived[i]);
  const slots = time('build', () => build(keys));
  assert.equal(time('reuse', () => build(keys, slots)), slots);
  const ordinals = time('lookup', () => derived.map(id => slots.get(id)));
  assert.deepEqual(sorted.map(i => ordinals[i]), sorted.map((_, i) => i));
  const parts = derived.map(id => [id]);
  const lineage = time('merge', () => mergeDummyLineage(parts));
  assert.deepEqual(lineage, keys);
  assert.ok(time('membership', () => derived.every(id => hasDummyLineage(lineage, id))));
  return { cpuUs, wallUs, trace, sorted, codeUnits: keys.reduce((sum, id) => sum + id.length, 0) };
}

function compare(label, ids) {
  // Match lexical order *after* JSON escaping. A common prefix alone does
  // not guarantee that lexical order survives the derived-ID encoding.
  const escaped = ids.map(id => JSON.stringify(id));
  const order = [...ids.keys()];
  const short = [];
  order.slice().sort((a, b) => compareIds(escaped[a], escaped[b])).forEach((i, rank) => {
    short[i] = String(rank).padStart(6, '0');
  });
  let state = seed;
  for (let i = ids.length - 1; i > 0; i--) {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    const j = state % (i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  const baseline = measure(short, order);
  const samples = { short: [], original: [] };
  for (let trial = 0; trial <= trials; trial++) {
    const pair = [['original', ids], ['short', short]];
    for (const [kind, input] of trial % 2 ? pair.reverse() : pair) {
      const sample = measure(input, order);
      assert.deepEqual(sample.trace, baseline.trace);
      assert.deepEqual(sample.sorted, baseline.sorted);
      if (trial) samples[kind].push(sample);
    }
  }
  for (const [kind, runs] of Object.entries(samples)) {
    const medianCpuUs = {}, medianWallUs = {};
    for (const key of Object.keys(baseline.cpuUs)) {
      medianCpuUs[key] = runs.map(run => run.cpuUs[key]).sort((a, b) => a - b)[Math.floor(trials / 2)];
      medianWallUs[key] = runs.map(run => run.wallUs[key]).sort((a, b) => a - b)[Math.floor(trials / 2)];
    }
    console.log(JSON.stringify({ label, kind, seed, trials, ids: ids.length, comparisons: baseline.trace.length / 3,
      derivedCodeUnits: runs[0].codeUnits, medianCpuUs, medianWallUs }));
  }
}

const files = process.argv.slice(2);
if (!files.length) {
  // Mapped node ID maxima from the 640 x 2 and 15 x 128 module report.
  for (const length of [21952, 33472]) {
    compare('common-prefix-' + length, Array.from({ length: limit }, (_, i) => String(i).padStart(length, 'x')));
  }
}
for (const file of files) {
  for (const [key, ids] of Object.entries(JSON.parse(readFileSync(file, 'utf8')))) {
    assert.ok(Array.isArray(ids) && ids.length && ids.every(id => typeof id === 'string'));
    const count = Math.min(ids.length, limit);
    compare(basename(file) + '/' + key, Array.from({ length: count }, (_, i) => ids[Math.floor(i * ids.length / count)]));
  }
}
