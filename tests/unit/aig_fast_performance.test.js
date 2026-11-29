import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { layoutMeasuredDag } from "../../tools/research/aig_fast_layout/layout.mjs";
import { evaluateCurveQuality } from "../../tools/research/aig_fast_layout/quality.mjs";
import { deepHash, parsePerformanceArgs, runPerformance } from "../../tools/research/aig_fast_layout/performance.mjs";
import { hashJson, sha256 } from "../../tools/research/aig_dot_baseline/validation.mjs";

const layoutUrl = new URL("../../tools/research/aig_fast_layout/layout.mjs", import.meta.url).href;
const actualImport = `import { layoutMeasuredDag as real } from ${JSON.stringify(layoutUrl)};\n`;
const delegate = `export { layoutMeasuredDag } from ${JSON.stringify(layoutUrl)};\n`;
const readJson = path => readFile(path, "utf8").then(JSON.parse);
const writeJson = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + "\n");
const lines = path => readFile(path, "utf8").then(text => text.trim() ? text.trim().split("\n").map(JSON.parse) : []);

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "aig-performance-"));
  const baseline = join(directory, "dc_runs", "accepted"), baselineModuleDir = join(directory, "tools", "research", "aig_fast_layout");
  const candidateModuleDir = join(directory, "candidate");
  for (const path of [baseline, baselineModuleDir, candidateModuleDir]) await mkdir(path, { recursive: true });
  await writeFile(join(baselineModuleDir, "layout.mjs"), delegate);
  await writeFile(join(candidateModuleDir, "layout.mjs"), delegate);
  const measured = { nodes: [
    { id: "a", kind: "pi", level: 0 }, { id: "b", kind: "pi", level: 0 },
    { id: "g", kind: "and", level: 1 }, { id: "y", kind: "po", level: 1 }
  ].map(node => ({ ...node, width: 54, height: 36, shapes: [{ type: "ellipse", cx: 0, cy: 0, rx: 27, ry: 18 }],
    labels: [{ x: 0, y: 4, text: node.id, fontFamily: "Arial", fontSize: 12, textAnchor: "middle" }] })),
  edges: [{ id: "ag", source: "a", target: "g", slot: 0, inverted: false },
    { id: "bg", source: "b", target: "g", slot: 1, inverted: true }, { id: "gy", source: "g", target: "y", slot: 0, inverted: false }] };
  const accepted = layoutMeasuredDag(measured, { viewStyle: "standard" }), quality = evaluateCurveQuality(accepted.geometry);
  assert.equal(quality.incomplete, false);
  for (const key of ["curveNodeCollisionCount", "arrowNodeCollisionCount", "overlapAmbiguityCount", "nodeBoundingBoxOverlapCount"]) assert.equal(quality[key], 0, key);
  const cases = [];
  for (const id of ["tiny-z", "tiny-a"]) {
    const key = `${id}--standard`, output = join(baseline, key); await mkdir(output);
    const result = { id, viewStyle: "standard", stats: { options: accepted.stats.options }, quality,
      geometrySha256: hashJson(accepted.geometry), measurementSha256: hashJson(measured) };
    await writeJson(join(output, "candidate_result.json"), result);
    await writeJson(join(output, "measured.json"), measured); await writeJson(join(output, "geometry.json"), accepted.geometry);
    cases.push({ ...result, status: "completed", directory: key });
  }
  await writeJson(join(baseline, "manifest.json"), { sourceFiles: { "tools/research/aig_fast_layout/layout.mjs": sha256(delegate) } });
  await writeJson(join(baseline, "summary.json"), { cases });
  const hashes = {};
  for (const entry of await readdir(baseline, { withFileTypes: true })) {
    if (entry.isFile()) hashes[entry.name] = sha256(await readFile(join(baseline, entry.name)));
    else for (const name of await readdir(join(baseline, entry.name))) hashes[`${entry.name}/${name}`] = sha256(await readFile(join(baseline, entry.name, name)));
  }
  await writeJson(join(baseline, "artifacts.sha256.json"), hashes);
  return { directory, baseline, baselineModuleDir, candidateModuleDir, accepted, measured,
    request: { baseline, candidateModuleDir, timeoutMs: 10000, output: join(directory, "performance") } };
}

test("performance deep hash ignores object/JSON formatting but preserves actual geometry and array order", () => {
  assert.equal(deepHash({ z: [1, 2], a: { y: 3, x: 4 } }), deepHash(JSON.parse('{"a":{"x":4,"y":3},"z":[1,2]}')));
  assert.notEqual(deepHash({ nodes: [1, 2] }), deepHash({ nodes: [2, 1] }));
  assert.notEqual(deepHash({ x: 1 }), deepHash({ x: 1.00001 }));
  const cyclic = {}; cyclic.self = cyclic;
  for (const input of [cyclic, { x: NaN }, { x: undefined }]) assert.throws(() => deepHash(input), error => error.code === "AIG_FAST_PERFORMANCE_JSON");
  assert.deepEqual(parsePerformanceArgs(["--case", "epfl-adder", "--view", "standard", "--repeats", "3"]),
    { cases: ["epfl-adder"], view: "standard", repeats: 3 });
  assert.throws(() => parsePerformanceArgs(["--repeats", "--output", "x"]), /Missing argument/);
});

test("paired real Workers preserve accepted geometry, exclude warmups, and alternate serial samples in stable case order", async () => {
  const f = await fixture();
  try {
    const result = await runPerformance(f.request);
    assert.equal(result.status, "completed", result.logs);
    assert.equal(result.sampleCount, 12); assert.equal(result.excludedWarmupCount, 4); assert.equal(result.logs, "");
    assert.deepEqual(result.cases.map(item => item.id), ["tiny-a", "tiny-z"]);
    const samples = await lines(join(f.request.output, "samples.jsonl")), warmups = await lines(join(f.request.output, "warmups.jsonl"));
    assert.equal(samples.length, 12); assert.equal(warmups.length, 4);
    assert.deepEqual(samples.map(row => row.caseId), [...Array(6).fill("tiny-a"), ...Array(6).fill("tiny-z")]);
    assert.deepEqual(samples.slice(0, 6).map(row => row.variant), ["baseline", "candidate", "candidate", "baseline", "baseline", "candidate"]);
    for (const row of samples) {
      assert.equal(row.warmup, false); assert.equal(row.geometryHash, deepHash(f.accepted.geometry));
      assert.equal(row.inputImmutable, true); assert.equal(row.optionsUnchanged, true);
      assert.ok(row.layoutMs >= 0 && row.workerWallMs >= row.layoutMs && row.requestWallMs >= row.layoutMs);
      assert.ok(row.memoryBefore.heapUsed > 0 && row.memoryAfterLayout.rss > 0);
      assert.ok(Object.values(row.phasesMs).every(Number.isFinite));
    }
    for (const item of result.cases) for (const variant of ["baseline", "candidate"]) {
      assert.equal(item.timings[variant].layoutMs.count, 3);
      assert.equal(new Set(samples.filter(row => row.caseId === item.id && row.variant === variant).map(row => row.threadId)).size, 1);
    }
    const manifest = await readJson(join(f.request.output, "manifest.json"));
    assert.equal(manifest.options.baselineModuleDir, f.baselineModuleDir);
    assert.equal(manifest.options.isolation, "persistent");
    assert.equal(manifest.cases[0].options.maxWork, f.accepted.stats.options.maxWork);
    assert.equal(manifest.variants.baseline.files["layout.mjs"], sha256(delegate));
    assert.match(manifest.policy.memory, /process-wide/); assert.match(manifest.policy.timing, /No quality evaluator/);
    assert.equal(manifest.cases.some(item => Object.hasOwn(item, "measured") || Object.hasOwn(item, "geometry")), false);
    assert.deepEqual(await readJson(join(f.baseline, "tiny-a--standard/measured.json")), f.measured);
    assert.equal(await readFile(join(f.request.output, "failure.jsonl"), "utf8"), "");
  } finally { await rm(f.directory, { recursive: true, force: true }); }
});

test("sample isolation creates fresh Workers and performs excluded warmups for every measured sample", async () => {
  const f = await fixture();
  try {
    const result = await runPerformance({ ...f.request, cases: ["tiny-a"], repeats: 2, warmups: 2, isolation: "sample" });
    assert.equal(result.status, "completed", result.logs);
    assert.equal(result.sampleCount, 4); assert.equal(result.excludedWarmupCount, 8);
    const samples = await lines(join(f.request.output, "samples.jsonl")), warmups = await lines(join(f.request.output, "warmups.jsonl"));
    assert.equal(new Set(samples.map(row => row.threadId)).size, 4);
    for (const row of samples) assert.equal(warmups.filter(warmup => warmup.threadId === row.threadId).length, 2);
  } finally { await rm(f.directory, { recursive: true, force: true }); }
});

test("performance failures preserve original Worker error, case/phase and failed status without accepting divergent output", async t => {
  const f = await fixture();
  function checkFailure(result, code, phase) {
    assert.equal(result.status, "failed"); assert.equal(result.error.code || "AIG_FAST_PERFORMANCE_FAILED", code);
    const rows = result.logs.trim().split("\n").map(JSON.parse); assert.equal(rows.length, 1);
    assert.equal(rows[0].details.operation, "aig-fast-layout-performance"); assert.equal(rows[0].details.code, code);
    assert.equal(rows[0].details.caseId, "tiny-a"); assert.equal(rows[0].details.viewStyle, "standard");
    assert.equal(rows[0].details.variant, "candidate"); assert.equal(rows[0].details.workerPhase, phase);
    assert.ok(rows[0].details.error.stack); return rows[0];
  }
  try {
    await t.test("geometry mismatch", async () => {
      await writeFile(join(f.candidateModuleDir, "layout.mjs"), actualImport + 'export function layoutMeasuredDag(input, options) { const value=real(input, options); value.geometry.nodes[0].center.x+=1; return value; }');
      const output = join(f.directory, "mismatch"), result = await runPerformance({ ...f.request, output, cases: ["tiny-a"] });
      checkFailure(result, "AIG_FAST_PERFORMANCE_GEOMETRY", "geometry-verification");
      assert.equal(result.sampleCount, 0); assert.equal((await readJson(join(output, "summary.json"))).status, "failed");
    });
    await t.test("input mutation", async () => {
      await writeFile(join(f.candidateModuleDir, "layout.mjs"), actualImport + 'export function layoutMeasuredDag(input, options) { const value=real(input, options); input.nodes[0].level+=1; return value; }');
      const result = await runPerformance({ ...f.request, output: join(f.directory, "mutation"), cases: ["tiny-a"] });
      checkFailure(result, "AIG_FAST_PERFORMANCE_MUTATION", "geometry-verification");
    });
    await t.test("later divergence keeps partial samples but cannot publish a successful comparison", async () => {
      await writeFile(join(f.candidateModuleDir, "layout.mjs"), actualImport + 'let calls=0; export function layoutMeasuredDag(input, options) { const value=real(input, options); if (++calls>=3) value.geometry.nodes[0].center.x+=1; return value; }');
      const output = join(f.directory, "late-mismatch"), result = await runPerformance({ ...f.request, output, cases: ["tiny-a"] });
      const row = checkFailure(result, "AIG_FAST_PERFORMANCE_GEOMETRY", "geometry-verification");
      assert.equal(row.details.warmup, false); assert.equal(row.details.iteration, 1);
      assert.equal(result.sampleCount, 2); assert.equal((await lines(join(output, "samples.jsonl"))).length, 2);
      assert.equal((await readJson(join(output, "summary.json"))).status, "failed");
    });
    await t.test("original exception and cause", async () => {
      await writeFile(join(f.candidateModuleDir, "layout.mjs"), 'export function layoutMeasuredDag() { throw new Error("candidate exploded", {cause:new Error("original cause")}); }');
      const result = await runPerformance({ ...f.request, output: join(f.directory, "exception"), cases: ["tiny-a"] });
      const row = checkFailure(result, "AIG_FAST_PERFORMANCE_FAILED", "warmup-layout");
      assert.equal(row.details.error.message, "candidate exploded"); assert.equal(row.details.error.cause.message, "original cause");
      assert.match(row.details.error.stack, /candidate[\\/]layout\.mjs/);
    });
    await t.test("bounded synchronous Worker timeout", async () => {
      await writeFile(join(f.candidateModuleDir, "layout.mjs"), 'export function layoutMeasuredDag() { while (true) {} }');
      const result = await runPerformance({ ...f.request, output: join(f.directory, "timeout"), cases: ["tiny-a"], timeoutMs: 1500 });
      checkFailure(result, "AIG_FAST_PERFORMANCE_TIMEOUT", "warmup-layout");
    });
  } finally { await rm(f.directory, { recursive: true, force: true }); }
});

test("frozen provenance, explicit capacities and exclusive output are enforced before accepting performance evidence", async () => {
  const f = await fixture();
  try {
    const existing = join(f.directory, "existing"); await mkdir(existing); await writeFile(join(existing, "sentinel"), "keep");
    const occupied = await runPerformance({ ...f.request, output: existing });
    assert.equal(occupied.status, "failed"); assert.equal(occupied.error.code, "EEXIST");
    assert.deepEqual(await readdir(existing), ["sentinel"]);
    for (const change of [{ repeats: 0 }, { warmups: 0 }, { timeoutMs: Infinity }, { isolation: "shared" }]) {
      const result = await runPerformance({ ...f.request, ...change });
      assert.equal(result.status, "failed"); assert.equal(result.error.code, "AIG_FAST_PERFORMANCE_ARGUMENT");
    }
    await writeFile(join(f.baselineModuleDir, "layout.mjs"), delegate + "// changed since acceptance\n");
    const stale = await runPerformance({ ...f.request, output: join(f.directory, "stale") });
    assert.equal(stale.status, "failed"); assert.equal(stale.error.code, "AIG_FAST_PERFORMANCE_BASELINE_CODE");
    await writeFile(join(f.baselineModuleDir, "layout.mjs"), delegate);
    await writeFile(join(f.baseline, "tiny-a--standard/measured.json"), "{}\n");
    const corrupt = await runPerformance({ ...f.request, output: join(f.directory, "corrupt") });
    assert.equal(corrupt.status, "failed"); assert.equal(corrupt.error.code, "AIG_FAST_PERFORMANCE_ARTIFACT");
    const cli = spawnSync(process.execPath, [fileURLToPath(new URL("../../tools/research/aig_fast_layout/performance.mjs", import.meta.url)), "--unknown", "x"], { encoding: "utf8" });
    assert.equal(cli.status, 1);
    const row = JSON.parse(cli.stderr.trim()); assert.equal(row.details.operation, "aig-fast-layout-performance");
    assert.equal(row.details.workerPhase, "arguments"); assert.match(row.details.error.message, /Unknown argument/);
  } finally { await rm(f.directory, { recursive: true, force: true }); }
});
