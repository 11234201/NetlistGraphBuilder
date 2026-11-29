import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { parseProviderPerformanceArgs, runProviderPerformance } from "../../tools/research/aig_provider_performance/run.mjs";
import { deepHash } from "../../tools/research/aig_fast_layout/performance.mjs";
import { createMeasuredDag } from "../../tools/research/aig_fast_layout/measurement.mjs";
import { layoutMeasuredDag } from "../../tools/research/aig_fast_layout/layout.mjs";
import { projectAigDot } from "../../src/domains/aig/aig_projection.js";
import { sha256, hashJson } from "../../tools/research/aig_dot_baseline/validation.mjs";
import { createProcessLog } from "../../src/app/processLog.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const moduleDirectory = join(root, "tools/research/aig_fast_layout");
const runner = join(root, "tools/research/aig_provider_performance/run.mjs");
const readJson = path => readFile(path, "utf8").then(JSON.parse);
const writeJson = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + "\n");
const rows = text => text.trim() ? text.trim().split("\n").map(JSON.parse) : [];

async function fileHashes(directory) {
  const files = {};
  async function walk(path) {
    for (const item of await readdir(path, { withFileTypes: true })) {
      if ([".git", "node_modules", "dc_runs", "artifacts.sha256.json"].includes(item.name)) continue;
      const target = join(path, item.name);
      if (item.isDirectory()) await walk(target);
      else if (item.isFile()) files[relative(directory, target).replaceAll("\\", "/")] = sha256(await readFile(target));
    }
  }
  await walk(directory);
  return files;
}

async function seal(directory) {
  await writeJson(join(directory, "artifacts.sha256.json"), await fileHashes(directory));
}

// Small synthetic frozen artifacts exercise coordinator provenance, not visual
// acceptance. Measurement extraction and candidate layout use the real modules;
// no WASM layout or benchmark Worker is launched by these runner tests.
async function fixture(t, ids = ["runner-a"]) {
  const directory = await mkdtemp(join(tmpdir(), "aig-provider-runner-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const accepted = join(directory, "accepted"), dotBaseline = join(directory, "original");
  await mkdir(accepted); await mkdir(dotBaseline);
  const model = { nodes: [{ id: "a", kind: "pi", label: "input\\a", level: 0 },
    { id: "b", kind: "pi", label: "b", level: 0 }, { id: "g", kind: "and", label: "1", level: 1 },
    { id: "y", kind: "po", label: "out", level: 1 }],
  edges: [{ id: "ag", source: "a", target: "g", slot: 0, inverted: false },
    { id: "bg", source: "b", target: "g", slot: 1, inverted: true }, { id: "gy", source: "g", target: "y", slot: 0, inverted: false }] };
  const dotGeometry = { kind: "curve-geometry.v1", bounds: { width: 400, height: 400 },
    nodes: model.nodes.map((node, i) => ({ id: node.id, center: { x: 60 + i * 80, y: 50 + i * 80 }, width: 54, height: 36,
      shapes: [{ type: "ellipse", cx: 60 + i * 80, cy: 50 + i * 80, rx: 27, ry: 18 }],
      labels: [{ x: 60 + i * 80, y: 54 + i * 80, text: node.label, fontFamily: "Arial", fontSize: 12, textAnchor: "middle" }] })), edges: [] };
  const measured = createMeasuredDag(model, dotGeometry);
  const candidate = layoutMeasuredDag(measured, { viewStyle: "standard" });
  const presentation = { viewStyle: "standard", connectionHighlight: "all", structureLabels: true };
  const measurementPresentation = { viewStyle: "abc", connectionHighlight: "all", structureLabels: true };
  const sourceHash = sha256("small immutable test source");
  const originalCases = [], acceptedCases = [], frozenCases = [];
  for (const id of ids) {
    for (const viewStyle of ["standard", "abc"]) {
      const key = `${id}--${viewStyle}`, path = join(dotBaseline, key); await mkdir(path);
      const view = viewStyle === "standard" ? presentation : measurementPresentation;
      const dot = projectAigDot(model, view);
      await writeJson(join(path, "model.json"), model);
      await writeFile(join(path, "input.dot"), dot);
      await writeJson(join(path, "request.json"), { definition: { id, viewStyle }, presentation: view,
        inputSha256: sourceHash, levelSha256: null, dotSha256: sha256(dot) });
      await writeJson(join(path, "geometry.json"), dotGeometry);
      const outcome = { id, viewStyle, status: "completed", graphvizVersion: "16.1.0", geometrySha256: hashJson(dotGeometry) };
      await writeJson(join(path, "outcome.json"), outcome);
      originalCases.push({ ...outcome, directory: key });
    }
    const key = `${id}--standard`, path = join(accepted, key); await mkdir(path);
    const result = { id, viewStyle: "standard", stats: candidate.stats, sourceSha256: sourceHash,
      dotSha256: sha256(projectAigDot(model, presentation)), measurementDirectory: join(dotBaseline, `${id}--abc`),
      measurementSha256: hashJson(measured), geometrySha256: hashJson(candidate.geometry),
      quality: { incomplete: false, curveNodeCollisionCount: 0, arrowNodeCollisionCount: 0, overlapAmbiguityCount: 0, nodeBoundingBoxOverlapCount: 0 } };
    await writeJson(join(path, "candidate_result.json"), result);
    await writeJson(join(path, "measured.json"), measured);
    await writeJson(join(path, "geometry.json"), candidate.geometry);
    acceptedCases.push({ id, viewStyle: "standard", status: "completed", directory: key, geometrySha256: result.geometrySha256 });
    frozenCases.push({ id, viewStyle: "standard", key, optionsHash: deepHash(candidate.stats.options),
      measuredHash: deepHash(measured), acceptedGeometryHash: deepHash(candidate.geometry) });
  }
  await writeJson(join(accepted, "manifest.json"), { sourceTreeSha256: "fixture-source-identity" });
  await writeJson(join(accepted, "summary.json"), { status: "completed", cases: acceptedCases });
  await writeJson(join(dotBaseline, "manifest.json"), { graphvizVersion: "16.1.0" });
  await writeJson(join(dotBaseline, "summary.json"), { cases: originalCases });
  await seal(accepted); await seal(dotBaseline);
  const files = await fileHashes(moduleDirectory);
  assert.equal(Object.keys(files).length, 48, "The coordinator tests use the actual complete P1 module-file set");
  const candidateFreezeManifest = join(directory, "freeze.json");
  const freeze = { schema: "aig-fast-paired-performance.v1", variants: { candidate: {
    directory: moduleDirectory, files, sha256: deepHash(files) } }, cases: frozenCases };
  await writeJson(candidateFreezeManifest, freeze);
  return { directory, model, measured, candidate, dotGeometry, presentation, measurementPresentation, freeze,
    options: { accepted, dotBaseline, candidateModuleDir: moduleDirectory, candidateFreezeManifest,
      output: join(directory, "output"), cases: ids, views: ["standard"], repeats: 3, warmups: 1, timeoutMs: 180000 } };
}

function observer(overrides = {}) {
  const calls = [], stdout = [], stderr = [], log = createProcessLog({ capacity: 20 });
  const deps = { log, stdout: line => stdout.push(line), stderr: line => stderr.push(line),
    runCaseWorker: async (data, options) => {
      calls.push({ data, options });
      return { id: data.id, viewStyle: data.viewStyle, status: "completed", logs: "", checks: { fixture: true },
        timings: { candidate: { count: 3, median: 12 }, dot: { count: 3, median: 10 } } };
    }, ...overrides };
  return { deps, calls, stdout, stderr, log };
}

async function assertFailure(f, capture, result, code, phase, caseId = null) {
  assert.equal(result.status, "failed"); assert.equal(result.error.code, code);
  const entries = rows(capture.stderr.join("")); assert.equal(entries.length, 1);
  const details = entries[0].details;
  assert.equal(details.operation, "aig-provider-performance"); assert.equal(details.code, code);
  assert.equal(details.workerPhase, phase); assert.equal(details.caseId, caseId);
  assert.equal(details.error.code, code); assert.ok(details.error.stack);
  if (phase !== "exclusive-output" && phase !== "arguments") {
    assert.deepEqual(rows(await readFile(join(f.options.output, "failure.jsonl"), "utf8")), entries);
    assert.equal((await readJson(join(f.options.output, "summary.json"))).status, "failed");
  }
  return details;
}

test("provider CLI defaults to all 18 EPFL views, bounded pairs and stable deduplicated selection", () => {
  const args = ["--accepted", "accepted", "--dot-baseline", "baseline", "--candidate-module-dir", "modules",
    "--candidate-freeze-manifest", "freeze.json", "--output", "output"];
  const parsed = parseProviderPerformanceArgs(args);
  assert.equal(parsed.cases.length, 9); assert.deepEqual(parsed.views, ["abc", "standard"]);
  assert.equal(parsed.cases.length * parsed.views.length, 18);
  assert.deepEqual(parsed.cases, ["epfl-adder", "epfl-bar", "epfl-cavlc", "epfl-ctrl", "epfl-dec", "epfl-i2c", "epfl-int2float", "epfl-priority", "epfl-router"]);
  assert.equal(parsed.repeats, 3); assert.equal(parsed.warmups, 1); assert.equal(parsed.timeoutMs, 180000);
  assert.equal(parsed.accepted, resolve("accepted"));
  const selected = parseProviderPerformanceArgs([...args, "--case", "runner-z", "--case", "runner-a", "--case", "runner-z",
    "--view", "standard", "--view", "standard"]);
  assert.deepEqual(selected.cases, ["runner-a", "runner-z"]); assert.deepEqual(selected.views, ["standard"]);
  for (const extra of [["--repeats", "1", "--repeats", "2"], ["--warmups", "1", "--warmups", "2"],
    ["--timeout-ms", "100", "--timeout-ms", "200"], ["--output", "other"], ["--warmups", "0"],
    ["--repeats", "21"], ["--timeout-ms", "NaN"], ["--view", "elk"], ["--unknown", "x"],
    ["--reference-override", "runner-a--standard=x", "--reference-override", "runner-a--standard=y"], ["--case"]]) {
    assert.throws(() => parseProviderPerformanceArgs([...args, ...extra]), error => error.code === "AIG_PROVIDER_PERFORMANCE_ARGUMENT");
  }
  assert.throws(() => parseProviderPerformanceArgs([]), /Required argument/);
  const cli = spawnSync(process.execPath, [runner, "--unknown", "x"], { encoding: "utf8" });
  assert.equal(cli.status, 1); assert.equal(cli.stdout, "");
  const failure = rows(cli.stderr); assert.equal(failure.length, 1);
  assert.equal(failure[0].details.workerPhase, "arguments");
  assert.equal(failure[0].details.operation, "aig-provider-performance");
  assert.equal(failure[0].details.error.code, "AIG_PROVIDER_PERFORMANCE_ARGUMENT");
});

test("provider coordinator preserves exclusive output and logs argument/source failures without launching a Worker", async t => {
  const f = await fixture(t), capture = observer();
  await mkdir(f.options.output); await writeFile(join(f.options.output, "sentinel"), "user-owned");
  const occupied = await runProviderPerformance(f.options, capture.deps);
  await assertFailure(f, capture, occupied, "EEXIST", "exclusive-output");
  assert.deepEqual(await readdir(f.options.output), ["sentinel"]);
  assert.equal(await readFile(join(f.options.output, "sentinel"), "utf8"), "user-owned");
  assert.equal(capture.calls.length, 0);
  const invalidCapture = observer();
  const invalid = await runProviderPerformance({ ...f.options, repeats: 0 }, invalidCapture.deps);
  await assertFailure(f, invalidCapture, invalid, "AIG_PROVIDER_PERFORMANCE_ARGUMENT", "arguments");
  assert.equal(invalidCapture.calls.length, 0);
});

test("provider coordinator rejects stale P1 source fingerprint before launching a Worker", async t => {
  const f = await fixture(t), capture = observer();
  f.freeze.variants.candidate.files["layout.mjs"] = "0".repeat(64);
  f.freeze.variants.candidate.sha256 = deepHash(f.freeze.variants.candidate.files);
  await writeJson(f.options.candidateFreezeManifest, f.freeze);
  const result = await runProviderPerformance(f.options, capture.deps);
  await assertFailure(f, capture, result, "AIG_PROVIDER_PERFORMANCE_FREEZE", "verify-vendor-and-source-freeze");
  assert.equal(capture.calls.length, 0);
  assert.equal((await readJson(join(f.options.output, "manifest.json"))).options.candidateFreezeManifest, f.options.candidateFreezeManifest);
});

test("provider coordinator rejects corrupted frozen artifacts with original case/phase diagnostics", async t => {
  const f = await fixture(t), capture = observer();
  await writeFile(join(f.options.accepted, "runner-a--standard/measured.json"), "{}\n");
  const result = await runProviderPerformance(f.options, capture.deps);
  const details = await assertFailure(f, capture, result, "AIG_PROVIDER_PERFORMANCE_ARTIFACT", "verify-frozen-case", "runner-a");
  assert.equal(details.viewStyle, "standard"); assert.equal(details.documentId, "performance:runner-a");
  assert.equal(details.jobId, "runner-a:standard"); assert.match(details.error.diagnostic.artifact, /measured\.json$/);
  assert.equal(capture.calls.length, 0);
  assert.equal((await readJson(join(f.options.output, "manifest.json"))).candidateCode.sha256, f.freeze.variants.candidate.sha256);
});

test("provider coordinator rejects an internally hashed but wrong-view measurement source", async t => {
  const f = await fixture(t), capture = observer();
  const path = join(f.options.dotBaseline, "runner-a--abc/request.json"), request = await readJson(path);
  request.levelSha256 = sha256("different input-level source"); await writeJson(path, request); await seal(f.options.dotBaseline);
  const result = await runProviderPerformance(f.options, capture.deps);
  await assertFailure(f, capture, result, "AIG_PROVIDER_PERFORMANCE_MEASUREMENT_SOURCE", "verify-live-measurement-source", "runner-a");
  assert.equal(capture.calls.length, 0);
});

test("provider coordinator forwards immutable model/presentations and deep hashes without frozen measurements or geometry", async t => {
  const f = await fixture(t, ["runner-z", "runner-a"]), capture = observer();
  const result = await runProviderPerformance(f.options, capture.deps);
  assert.equal(result.status, "completed", JSON.stringify(result.error));
  assert.deepEqual(capture.calls.map(call => call.data.id), ["runner-a", "runner-z"]);
  assert.deepEqual(result.cases.map(item => item.directory), ["runner-a--standard", "runner-z--standard"]);
  for (const { data, options } of capture.calls) {
    assert.deepEqual(data.model, f.model); assert.deepEqual(data.presentation, f.presentation);
    assert.deepEqual(data.measurementPresentation, f.measurementPresentation);
    assert.deepEqual(data.layoutOptions, f.candidate.stats.options);
    for (const field of ["measured", "geometry", "candidateGeometry", "dotGeometry", "measurementGeometry", "dot", "evidence"]) assert.equal(Object.hasOwn(data, field), false, field);
    assert.deepEqual(Object.fromEntries(Object.entries(data).filter(([key]) => key.endsWith("Hash"))), {
      modelHash: deepHash(f.model), presentationHash: deepHash(f.presentation), optionsHash: deepHash(f.candidate.stats.options),
      acceptedStatsHash: deepHash(f.candidate.stats), expectedMeasuredHash: deepHash(f.measured),
      candidateGeometryHash: deepHash(f.candidate.geometry), expectedDotHash: deepHash(projectAigDot(f.model, f.presentation)),
      measurementPresentationHash: deepHash(f.measurementPresentation), measurementDotHash: deepHash(projectAigDot(f.model, f.measurementPresentation)),
      measurementGeometryHash: deepHash(f.dotGeometry), dotGeometryHash: deepHash(f.dotGeometry)
    });
    assert.equal(data.repeats, 3); assert.equal(data.warmups, 1); assert.equal(data.graphvizVersion, "16.1.0");
    assert.equal(options.timeoutMs, 180000); assert.equal(options.operation, "aig-provider-performance");
    assert.equal(options.codePrefix, "AIG_PROVIDER_PERFORMANCE"); assert.equal(typeof options.workerFactory, "function");
    assert.equal(await readFile(join(data.output, "failure.jsonl"), "utf8"), "");
    assert.deepEqual((await readJson(join(data.output, "outcome.json"))).timings, result.cases[0].timings);
  }
  const manifest = await readJson(join(f.options.output, "manifest.json"));
  assert.equal(manifest.candidateFreeze.fileCount, 48);
  assert.equal(manifest.finalVerification.sourcesAndConsumedArtifactsUnchanged, true);
  assert.equal(manifest.finalVerification.candidateCode.sha256, manifest.candidateCode.sha256);
  assert.match(manifest.policy.candidateClock, /live full-dot acquisition/);
  assert.match(manifest.policy.candidateDependency, /neither node-only measurement nor a fully independent backend/);
  assert.match(manifest.policy.memoryScope, /no memory-reduction claim/);
  assert.equal(manifest.cases[0].measurementView, "abc");
  assert.equal(capture.stderr.length, 0); assert.equal(capture.log.entries().length, 0);
  assert.deepEqual(await readJson(join(f.options.accepted, "runner-a--standard/measured.json")), f.measured);
});

test("provider coordinator preserves original Worker constructor exception/cause once at the owning boundary", async t => {
  const f = await fixture(t), capture = observer(); let launched = 0;
  const cause = Object.assign(new Error("upstream original cause"), { code: "UPSTREAM_CODE", stack: "UpstreamOrigin:7" });
  const original = Object.assign(new Error("Worker construction failed", { cause }), { code: "TEST_WORKER_ORIGINAL", stack: "WorkerOrigin:42", line: 42, column: 9 });
  delete capture.deps.runCaseWorker;
  capture.deps.workerFactory = () => { launched++; throw original; };
  const result = await runProviderPerformance(f.options, capture.deps);
  assert.equal(result.status, "failed"); assert.equal(launched, 1);
  assert.equal(result.cases[0].status, "failed"); assert.equal(result.cases[0].failurePhase, "worker-start");
  const entries = rows(await readFile(join(f.options.output, "runner-a--standard/failure.jsonl"), "utf8"));
  assert.equal(entries.length, 1);
  const details = entries[0].details;
  assert.equal(details.operation, "aig-provider-performance"); assert.equal(details.code, original.code);
  assert.equal(details.caseId, "runner-a"); assert.equal(details.viewStyle, "standard");
  assert.equal(details.workerPhase, "worker-start"); assert.equal(details.error.stack, original.stack);
  assert.equal(details.error.cause.message, cause.message); assert.equal(details.error.cause.code, cause.code);
  assert.equal(details.error.cause.stack, cause.stack); assert.equal(details.error.line, 42); assert.equal(details.error.column, 9);
  assert.equal(capture.stderr.length, 0, "Worker failure must not be logged again by the coordinator");
  assert.equal((await readJson(join(f.options.output, "summary.json"))).status, "failed");
});

test("provider coordinator's own asynchronous failure preserves the original error and cause", async t => {
  const f = await fixture(t);
  const cause = Object.assign(new Error("upstream IO cause"), { code: "EIO", stack: "CauseOrigin:11" });
  const original = Object.assign(new Error("coordinator transport failed", { cause }), { code: "TEST_TRANSPORT", stack: "TransportOrigin:37", line: 37, column: 2 });
  const capture = observer({ runCaseWorker: async () => { throw original; } });
  const result = await runProviderPerformance(f.options, capture.deps);
  const details = await assertFailure(f, capture, result, "TEST_TRANSPORT", "paired-worker", "runner-a");
  assert.equal(details.error.stack, original.stack); assert.equal(details.error.cause.stack, cause.stack);
  assert.equal(details.error.cause.code, "EIO"); assert.equal(details.error.line, 37); assert.equal(details.error.column, 2);
  assert.equal(result.error.cause.message, cause.message);
});

test("provider coordinator keeps successful case records but fails the aggregate if consumed input changes during capture", async t => {
  const f = await fixture(t);
  const capture = observer();
  const observe = capture.deps.runCaseWorker;
  capture.deps.runCaseWorker = async (data, options) => {
    const record = await observe(data, options);
    await writeFile(join(f.options.accepted, "runner-a--standard/measured.json"), "{}\n");
    return record;
  };
  const result = await runProviderPerformance(f.options, capture.deps);
  await assertFailure(f, capture, result, "AIG_PROVIDER_PERFORMANCE_ARTIFACT", "final-provenance-check");
  assert.equal(result.cases.length, 1); assert.equal(result.cases[0].status, "completed");
  assert.equal((await readJson(join(f.options.output, "runner-a--standard/outcome.json"))).status, "completed");
  assert.equal((await readJson(join(f.options.output, "summary.json"))).status, "failed");
  assert.equal((await readJson(join(f.options.output, "manifest.json"))).finalVerification, undefined);
});

test("provider coordinator retains historical timeout evidence and requires a matching full extended reference", async t => {
  const f = await fixture(t), key = "runner-a--standard", originalPath = join(f.options.dotBaseline, key);
  const timeout = { id: "runner-a", viewStyle: "standard", status: "failed", failurePhase: "layout-cold", timeoutMs: 20000,
    error: { name: "TimeoutError", code: "AIG_BASELINE_TIMEOUT", message: "Original 20-second deadline" } };
  await writeJson(join(originalPath, "outcome.json"), timeout); await seal(f.options.dotBaseline);
  const rejected = observer();
  const rejectedResult = await runProviderPerformance(f.options, rejected.deps);
  await assertFailure(f, rejected, rejectedResult, "AIG_PROVIDER_PERFORMANCE_REFERENCE", "verify-dot-reference", "runner-a");
  assert.equal(rejected.calls.length, 0);
  const extended = join(f.directory, "extended"); await mkdir(extended);
  const request = await readJson(join(originalPath, "request.json")), vendor = await readJson(join(root, "vendor/graphviz/manifest.json"));
  const report = { schema: "aig-e3-extended-reference.v1", status: "completed", oraclePhase: "full", graphvizVersion: "16.1.0",
    inputUnchanged: true, originalBaselineOutcomeChanged: false, graphAttributes: {}, dotSha256: request.dotSha256,
    modelSha256: sha256(await readFile(join(originalPath, "model.json"))), vendorSha256: vendor.files.find(file => file.path === "viz.js").sha256,
    geometrySha256: hashJson(f.dotGeometry), baseline: originalPath, originalBaselineTimeoutMs: 20000, hardWorkerDeadlineMs: 120000 };
  await writeJson(join(extended, "result.json"), report); await writeJson(join(extended, "geometry.json"), f.dotGeometry);
  const capture = observer(), options = { ...f.options, output: join(f.directory, "extended-output"), referenceOverrides: { [key]: extended } };
  const result = await runProviderPerformance(options, capture.deps);
  assert.equal(result.status, "completed", JSON.stringify(result.error));
  const manifest = await readJson(join(options.output, "manifest.json"));
  assert.deepEqual(manifest.cases[0].originalOutcome, timeout);
  assert.equal(manifest.cases[0].reference.kind, "extended-full-frozen");
  assert.equal(manifest.cases[0].reference.originalBaselineTimeoutMs, 20000);
  assert.equal(manifest.policy.newPerApiDeadlineMs, 180000);
  assert.deepEqual(await readJson(join(originalPath, "outcome.json")), timeout);
  report.dotSha256 = "0".repeat(64); await writeJson(join(extended, "result.json"), report);
  f.options = { ...options, output: join(f.directory, "bad-extended-output") };
  const badCapture = observer(), bad = await runProviderPerformance(f.options, badCapture.deps);
  await assertFailure(f, badCapture, bad, "AIG_PROVIDER_PERFORMANCE_REFERENCE", "verify-dot-reference", "runner-a");
  assert.equal(badCapture.calls.length, 0);
});
