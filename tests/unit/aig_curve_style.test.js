import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateCurveStyle, compareCurveStyles, runCurveStyleCli } from '../../tools/research/aig_fast_layout/curve_style.mjs';

const edge = (id, ...paths) => ({ id, source: 'a', target: 'b', paths });
const graph = edges => ({ kind: 'curve-geometry.v1', nodes: [{ id: 'a' }, { id: 'b' }], edges });
const one = (path, options) => evaluateCurveStyle(graph([edge('wire', path)]), options).edges[0];
function freeze(value) { if (value && typeof value === 'object') { Object.freeze(value); for (const item of Object.values(value)) freeze(item); } return value; }
const near = (actual, expected, tolerance = 1e-10) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);

test('curve style separates cubic syntax from actual flattened bending', () => {
  const report = evaluateCurveStyle(graph([edge('line', 'M0 0 L10 0'), edge('straight-cubic', 'M0 0 C0 0 10 0 10 0')]));
  assert.equal(report.summary.cubicEdgeCount, 1);
  assert.equal(report.summary.cubicSegmentCount, 1);
  assert.equal(report.summary.nonStraightFlattenedEdgeCount, 0);
  for (const row of report.edges) {
    assert.equal(row.polylineLength, 10); assert.equal(row.endpointChordLength, 10);
    assert.equal(row.lengthToChordRatio, 1); assert.equal(row.absolutePolylineTurnRadians, 0);
    assert.equal(row.polylineTurnSignChanges, 0); assert.equal(row.horizontalDirectionChanges, 0);
  }
  const arch = one('M0 0 C0 10 10 10 10 0', { tolerance: 0.001 });
  assert.equal(arch.nonStraightFlattened, true);
  assert.ok(arch.polylineLength <= 20 && arch.polylineLength + arch.lengthErrorUpperBound >= 20);
  assert.ok(arch.absolutePolylineTurnRadians > 3 && arch.absolutePolylineTurnRadians < Math.PI);
  assert.equal(arch.polylineTurnSignChanges, 0);
  assert.equal(arch.horizontalDirectionChanges, 0);
});

test('known polyline turns and S bends distinguish turn-sign changes from horizontal reversals', () => {
  const zigzag = one('M0 0 L10 0 L10 10 L20 10 L20 20');
  near(zigzag.absolutePolylineTurnRadians, 3 * Math.PI / 2);
  assert.equal(zigzag.polylineTurnSignChanges, 2); assert.equal(zigzag.horizontalDirectionChanges, 0);
  near(zigzag.lengthToChordRatio, Math.SQRT2);
  const reverse = one('M0 0 L10 0 L10 10 L0 10 L0 20 L10 20');
  assert.equal(reverse.horizontalDirectionChanges, 2);
  const s = one('M0 0 C0 10 10 -10 10 0', { tolerance: 0.001 });
  assert.equal(s.polylineTurnSignChanges, 1);
  assert.equal(s.horizontalDirectionChanges, 0);
  assert.ok(s.absolutePolylineTurnRadians > Math.PI);
});

test('subpaths never acquire imaginary joins; closed curves expose zero chord instead of infinite ratios', () => {
  const row = evaluateCurveStyle(graph([edge('split', 'M0 0 L10 0 M100 0 L100 10', 'M200 10 L190 10')])).edges[0];
  assert.equal(row.pathCount, 2); assert.equal(row.subpathCount, 3);
  assert.equal(row.polylineLength, 30); assert.equal(row.endpointChordLength, 30);
  assert.equal(row.absolutePolylineTurnRadians, 0); assert.equal(row.horizontalDirectionChanges, 0);
  const closed = one('M0 0 L10 0 L10 10 L0 0');
  assert.equal(closed.endpointChordLength, 0); assert.equal(closed.lengthToChordRatio, null);
  assert.equal(closed.zeroChordSubpathCount, 1);
  // Cubic command boundaries are real joins, unlike M boundaries.
  near(one('M0 0 C0 0 10 0 10 0 C10 0 10 10 10 10').absolutePolylineTurnRadians, Math.PI / 2);
});

test('relative paths, repeated command groups and stable input permutations retain metrics without mutation', () => {
  const absolute = one('M10 20 L20 20 C20 30 30 10 30 20 L40 20');
  const relative = one('m1e1,2e1 10,0 c0,10 10,-10 10,0 l10,0');
  for (const key of Object.keys(absolute)) assert.deepEqual(relative[key], absolute[key], key);
  const input = freeze(graph([edge('z', 'M0 0 L10 10'), edge('a', 'M0 0 C0 10 10 -10 10 0')]));
  const before = JSON.stringify(input), report = evaluateCurveStyle(input);
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(evaluateCurveStyle({ ...input, nodes: [...input.nodes].reverse(), edges: [...input.edges].reverse() }), report);
});

test('bounded diagnostics reject exhausted work rather than returning zero or partial success', () => {
  const input = graph([edge('curve', 'M0 0 C0 100 100 -100 100 0')]);
  for (const options of [{ maxSegments: 1 }, { maxFlattenDepth: 1, tolerance: 0.001 },
    { maxCubicSplits: 1 }, { maxPathCharacters: 1 }, { maxCommands: 1 }, { maxNodes: 1 }]) {
    assert.throws(() => evaluateCurveStyle(input, options), error => {
      assert.equal(error.code, 'AIG_CURVE_STYLE_BUDGET_EXCEEDED');
      assert.ok(error.diagnostic.limit); assert.match(error.stack, /curve_style.mjs/); return true;
    });
  }
  assert.throws(() => evaluateCurveStyle(graph([edge('a', 'M0 0 L1 1'), edge('b', 'M0 0 L1 1')]), { maxEdges: 1 }),
    { code: 'AIG_CURVE_STYLE_BUDGET_EXCEEDED' });
  assert.throws(() => evaluateCurveStyle(graph([edge('a', 'M0 0 L1 1', 'M0 0 L1 1')]), { maxPaths: 1 }),
    { code: 'AIG_CURVE_STYLE_BUDGET_EXCEEDED' });
});

test('invalid paths, identities, options and nonfinite arithmetic are explicit failures', () => {
  for (const path of ['', 'M0 0', 'M0 0 L0 0', 'M0 0 C0 0 0 0 0 0', 'M0 0 C1 2 3 4',
    'L0 0 L1 1', 'M0 0 Q1 1 2 2', 'M0 0 LInfinity 1', 'M0 0 L1e999 2', 'M0 0 Z',
    'M1e308 0 l1e308 0', 'M-1e308 0 L1e308 0']) {
    assert.throws(() => one(path), { code: 'AIG_CURVE_STYLE_INVALID_GEOMETRY' }, path);
  }
  const duplicate = graph([edge('same', 'M0 0 L1 1'), edge('same', 'M0 1 L1 0')]);
  assert.throws(() => evaluateCurveStyle(duplicate), /duplicate edge ID/);
  assert.throws(() => evaluateCurveStyle(graph([null, edge('wire', 'M0 0 L1 1')])),
    { code: 'AIG_CURVE_STYLE_INVALID_GEOMETRY' });
  assert.throws(() => evaluateCurveStyle(graph([edge('closed-huge', 'M0 0 L1e307 0 L0 0'),
    edge('short-open', 'M0 0 L0.000001 0')])), /summary ratio overflow/);
  const missing = graph([edge('wire', 'M0 0 L1 1')]); missing.edges[0].target = 'absent';
  assert.throws(() => evaluateCurveStyle(missing), /Missing edge endpoint/);
  for (const options of [{ tolerance: 0 }, { maxSegments: 1.5 }, { maxFlattenDepth: 31 }, { tolerance: 1e-8 },
    { turnSignEpsilonRadians: Math.PI }, { inventedOption: 1 }]) assert.throws(() => evaluateCurveStyle(graph([]), options),
    { code: 'AIG_CURVE_STYLE_INVALID_OPTIONS' });
});

test('comparison reports matched identity deltas, bounded worst edges, and missing identities separately', () => {
  const left = graph([edge('wire', 'M0 0 L10 0'), edge('left-only', 'M0 0 L0 1')]);
  const right = graph([edge('wire', 'M0 0 L5 0 L5 5 L10 5'), edge('right-only', 'M0 0 L0 1')]);
  const report = compareCurveStyles(left, right, { topCount: 1 });
  assert.equal(report.comparison.acceptanceGate, false); assert.equal(report.comparison.matchedEdgeCount, 1);
  assert.equal(report.comparison.leftOnlyCount, 1); assert.equal(report.comparison.rightOnlyCount, 1);
  assert.equal(report.comparison.topIncreases[0].id, 'wire'); assert.equal(report.comparison.topDecreases.length, 0);
  near(report.comparison.topIncreases[0].absolutePolylineTurnRadians, Math.PI);
  assert.equal(compareCurveStyles(right, left).comparison.topDecreases[0].id, 'wire');
  const changed = structuredClone(right); changed.edges[0].source = 'b';
  assert.throws(() => compareCurveStyles(left, changed), { code: 'AIG_CURVE_STYLE_IDENTITY_MISMATCH' });
  const bad = graph([edge('broken', 'M0 0 Q1 1 2 2')]);
  assert.throws(() => compareCurveStyles(left, bad), error => error.diagnostic.side === 'right' && error.diagnostic.edgeId === 'broken');
  assert.deepEqual(compareCurveStyles(graph([]), graph([])).left.summary.edgeCount, 0);
});

test('CLI writes reproducible input provenance once and logs original scoped failures exactly once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aig-curve-style-'));
  const left = join(directory, 'left.json'), right = join(directory, 'right.json'), output = join(directory, 'report.json');
  const run = async args => {
    let stdout = '', stderr = '';
    const status = await runCurveStyleCli(args, { stdout: { write(value) { stdout += value; } }, stderr: { write(value) { stderr += value; } } });
    return { status, stdout, stderr, logs: stderr.trim() ? stderr.trim().split('\n').map(line => JSON.parse(line)) : [] };
  };
  try {
    await writeFile(left, JSON.stringify(graph([edge('wire', 'M0 0 L10 0')])));
    await writeFile(right, JSON.stringify(graph([edge('wire', 'M0 0 L5 0 L5 5 L10 5')])));
    const args = ['--left', left, '--right', right, '--output', output];
    const success = await run(args); assert.equal(success.status, 0); assert.equal(success.stderr, '');
    const saved = await readFile(output, 'utf8'), report = JSON.parse(saved);
    assert.match(report.inputs.left.sha256, /^[a-f0-9]{64}$/); assert.match(report.toolSha256, /^[a-f0-9]{64}$/);
    assert.equal(report.inputs.left.path, left); assert.equal(report.status, 'completed');
    const existing = await run(args); assert.equal(existing.status, 1); assert.equal(existing.logs.length, 1);
    assert.equal(existing.logs[0].details.error.code, 'EEXIST'); assert.equal(await readFile(output, 'utf8'), saved);
    const absent = await run(['--left', left, '--right', join(directory, 'absent.json'), '--output', join(directory, 'new.json')]);
    assert.equal(absent.status, 1); assert.equal(absent.logs.length, 1);
    const detail = absent.logs[0].details;
    assert.equal(detail.operation, 'aig-curve-style'); assert.equal(detail.side, 'right');
    assert.equal(detail.error.code, 'ENOENT'); assert.match(detail.error.stack, /Error: ENOENT/);
    assert.match(detail.location.file, /curve_style.mjs/); assert.match(detail.inputPath, /absent.json$/);
    await writeFile(right, '{broken');
    const malformed = await run(args); assert.equal(malformed.logs.length, 1);
    assert.equal(malformed.logs[0].details.error.name, 'SyntaxError'); assert.equal(malformed.logs[0].details.side, 'right');
    await writeFile(right, JSON.stringify(graph([edge('wire', 'M0 0 C0 100 100 -100 100 0')])));
    const budget = await run([...args, '--max-segments', '1']); assert.equal(budget.status, 1); assert.equal(budget.logs.length, 1);
    assert.equal(budget.logs[0].details.code, 'AIG_CURVE_STYLE_BUDGET_EXCEEDED');
    assert.equal(budget.logs[0].details.diagnostic.side, 'right');
    assert.equal(budget.logs[0].details.diagnostic.edgeId, 'wire');
    const sinkFailure = await runCurveStyleCli(['--bad', 'flag'], { stderr: { write() { throw new Error('sink unavailable'); } } });
    assert.equal(sinkFailure, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
