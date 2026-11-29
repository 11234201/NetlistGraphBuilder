import test from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCaseWorker } from "../../tools/research/aig_dot_baseline/worker_runner.mjs";
import { hashJson, sha256, verifyGeometry } from "../../tools/research/aig_dot_baseline/validation.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const scope = { id: "shared-blif", viewStyle: "abc" };
const json = path => readFile(path, "utf8").then(JSON.parse);
const writeJson = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + "\n");

test("real frozen baseline to candidate pipeline validates provenance, reference geometry and failure scope", async t => {
  const directory = await mkdtemp(join(tmpdir(), "aig-fast-pipeline-"));
  const baselineDirectory = join(directory, "shared-blif--abc");
  try {
    await mkdir(baselineDirectory);
    const baseline = await runCaseWorker({ ...scope, path: "tests/fixtures/aig/shared_cone.blif", format: "blif",
      scope: "whole", root, output: baselineDirectory, repeats: 1, graphvizVersion: "16.1.0" });
    assert.equal(baseline.status, "completed", JSON.stringify(baseline.error));
    const { logs, ...outcome } = baseline;
    assert.equal(logs, "");
    await writeJson(join(baselineDirectory, "outcome.json"), outcome);
    const hashes = {};
    for (const name of await readdir(baselineDirectory)) {
      hashes[`shared-blif--abc/${name}`] = sha256(await readFile(join(baselineDirectory, name)));
    }
    const manifestPath = join(directory, "artifacts.sha256.json");
    await writeJson(manifestPath, hashes);
    const originalModel = await readFile(join(baselineDirectory, "model.json"));
    const originalGeometry = await readFile(join(baselineDirectory, "geometry.json"));
    const model = JSON.parse(originalModel);

    async function candidate(name, overrides = {}) {
      const output = join(directory, name);
      await mkdir(output);
      const result = await runCaseWorker({ ...scope, baselineDirectory, measurementDirectory: baselineDirectory,
        output, repeats: 1, sweeps: 2, graphvizVersion: "16.1.0", remeasureReference: true, ...overrides }, {
        operation: "aig-fast-layout-experiment", codePrefix: "AIG_FAST_EXPERIMENT",
        workerFactory: data => new Worker(new URL("../../tools/research/aig_fast_layout/worker.mjs", import.meta.url), { workerData: data }) });
      return { output, result };
    }
    function failure(result, code, phase = "prepare-measurement", viewStyle = "abc") {
      assert.equal(result.status, "failed");
      assert.equal(result.error.code, code);
      assert.equal(result.failurePhase, phase);
      const rows = result.logs.trim().split("\n").map(JSON.parse);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].details.operation, "aig-fast-layout-experiment");
      assert.equal(rows[0].details.caseId, scope.id);
      assert.equal(rows[0].details.viewStyle, viewStyle);
      assert.equal(rows[0].details.code, code);
      assert.equal(rows[0].details.workerPhase, phase);
      assert.match(rows[0].details.error.stack, /aig_fast_layout[\\/]worker\.mjs/);
      return rows[0];
    }

    await t.test("real candidate emits deterministic Scene and same-geometry remeasurement evidence", async () => {
      const { output, result } = await candidate("success", { routingPolicy: "taut", portalPolicy: "rank-plane", tautCornerRadius: 8 });
      assert.equal(result.status, "completed", JSON.stringify(result.error));
      assert.equal(result.logs, "");
      assert.equal(result.timingsMs.layoutWarm.count, 1);
      assert.equal(result.baseline.timingsMs.engineWarm.count, 1);
      assert.equal(result.baseline.timingSource, "remeasured");
      assert.deepEqual(result.baseline.remeasurementChecks, { geometryIdentity: true,
        geometryHashes: [baseline.geometrySha256, baseline.geometrySha256] });
      assert.deepEqual(result.baseline.engineWarnings, []);
      assert.equal(result.measurement.independentFontMeasurement, false);
      assert.equal(result.measurement.referencePositionsRetained, false);
      assert.equal(result.checks.scenePolarity, true);
      assert.equal(result.checks.sceneSlots, true);
      assert.equal(result.checks.permutationGeometry, true);
      assert.equal(result.stats.options.routingPolicy, "taut");
      assert.equal(result.stats.options.portalPolicy, "rank-plane");
      assert.equal(result.stats.options.tautCornerRadius, 8);
      const geometry = await json(join(output, "geometry.json"));
      verifyGeometry(model, geometry, "abc");
      assert.equal(result.geometrySha256, hashJson(geometry));
      const preserved = await json(join(output, "candidate_result.json"));
      assert.deepEqual(preserved.timingsMs, result.timingsMs);
      assert.deepEqual(preserved.checks, result.checks);
      assert.equal(result.baselineArtifacts[0].manifestSha256, sha256(await readFile(manifestPath)));
      for (const name of ["model.json", "request.json", "outcome.json", "input.dot", "geometry.json", "scene.svg"]) {
        assert.equal(result.baselineArtifacts[0].consumed[`shared-blif--abc/${name}`], hashes[`shared-blif--abc/${name}`]);
      }
      const svg = await readFile(join(output, "scene.svg"), "utf8");
      assert.match(svg, /xmlns="http:\/\/www.w3.org\/2000\/svg"/);
      assert.match(svg, /stroke-dasharray="5 4"/);
    });

    await t.test("source-based coordinates survive the Worker boundary and input permutations", async () => {
      const { output, result } = await candidate("dot-coordinates", { coordinatePolicy: "dot-ns",
        routingPolicy: "visible-portal", portalPolicy: "rank-plane", dotCoordinateIterationsPerNode: 3,
        dotCoordinateSearchSize: 12, maxDotCoordinateSearchWork: 500000 });
      assert.equal(result.status, "completed", JSON.stringify(result.error));
      assert.equal(result.stats.coordinatePolicy, "dot-ns");
      assert.equal(result.stats.options.routingPolicy, "visible-portal");
      assert.equal(result.stats.options.dotCoordinateIterationsPerNode, 3);
      assert.equal(result.stats.options.dotCoordinateSearchSize, 12);
      assert.equal(result.stats.options.maxDotCoordinateSearchWork, 500000);
      assert.equal(result.stats.rankTranslationPasses, 0);
      assert.equal(result.checks.permutationGeometry, true);
      assert.equal(result.checks.scenePolarity, true);
      assert.equal(result.checks.sceneSlots, true);
      assert.equal(result.measurement.referencePositionsRetained, false);
      assert.ok(result.stats.coordinateAuxObjective >= result.stats.coordinateProperWeightedL1);
      verifyGeometry(model, await json(join(output, "geometry.json")), "abc");
    });

    await t.test("source mincross uses the production view budget when the caller omits sweeps", async () => {
      const { result } = await candidate("source-mincross", { orderingPolicy: "dot-source", sweeps: undefined,
        coordinatePolicy: "dot-ns", routingPolicy: "dot-spline", portalPolicy: "rank-plane" });
      assert.equal(result.status, "completed", JSON.stringify(result.error));
      assert.equal(result.stats.orderingPolicy, "dot-source");
      assert.equal(result.stats.options.sweeps, 6);
      assert.equal(result.stats.options.dotSourceMinQuit, 2);
      assert.equal(result.stats.options.dotSourceMclimit, 0.25);
      assert.equal(result.stats.options.routingPolicy, "dot-spline");
      assert.equal(result.checks.permutationGeometry, true);
      assert.equal(result.checks.scenePolarity, true);
      assert.equal(result.checks.sceneSlots, true);
    });

    await t.test("continuous corridors cross the real Worker boundary without changing source semantics", async () => {
      const { result } = await candidate("continuous-corridor", { orderingPolicy: "dot-source", sweeps: undefined,
        coordinatePolicy: "dot-ns", routingPolicy: "dot-corridor", logicRankPolicy: "dot-ns",
        dotCoordinateTraversal: "source" });
      assert.equal(result.status, "completed", JSON.stringify(result.error));
      assert.equal(result.stats.options.routingPolicy, "dot-corridor");
      assert.equal(result.stats.options.dotCoordinateTraversal, "source");
      assert.equal(result.stats.options.logicRankPolicy, "dot-ns");
      assert.equal(result.checks.permutationGeometry, true);
      assert.equal(result.checks.scenePolarity, true);
      assert.equal(result.checks.sceneSlots, true);
      assert.equal(result.checks.inputImmutable, true);
      assert.equal(result.quality.incomplete, false);
      assert.equal(result.quality.curveNodeCollisionCount, 0);
      assert.equal(result.quality.arrowNodeCollisionCount, 0);
      assert.equal(result.quality.overlapAmbiguityCount, 0);
    });

    await t.test("invalid continuous-corridor limits preserve original error and Worker phase", async () => {
      const { result } = await candidate("invalid-corridor", { routingPolicy: "dot-corridor", dotCorridorProofDepth: 0 });
      assert.equal(result.status, "failed");
      assert.equal(result.error.code, "AIG_FAST_OPTIONS");
      assert.equal(result.failurePhase, "candidate-cold");
      const row = JSON.parse(result.logs.trim());
      assert.equal(row.details.operation, "aig-fast-layout-experiment");
      assert.equal(row.details.caseId, scope.id);
      assert.equal(row.details.viewStyle, "abc");
      assert.equal(row.details.workerPhase, "candidate-cold");
      assert.equal(row.details.error.code, "AIG_FAST_OPTIONS");
      assert.match(row.details.error.stack, /core_graph\.mjs/);
      assert.match(row.details.error.message, /continuous corridor/);
    });

    await t.test('explicit quality capacity crosses the Worker boundary without changing pivot limits or geometry precision', async () => {
      const { result } = await candidate('quality-profile', { workProfile:'quality', orderingPolicy:'dot-source',
        coordinatePolicy:'dot-ns', routingPolicy:'dot-corridor', logicRankPolicy:'dot-ns', dotCoordinateTraversal:'source' });
      assert.equal(result.status,'completed',JSON.stringify(result.error));
      assert.equal(result.workProfile,'quality');
      assert.equal(result.stats.options.maxWork,2000000000);
      assert.equal(result.stats.options.maxDotSplineRouteWork,2000000);
      assert.equal(result.stats.options.dotCoordinateIterationsPerNode,2);
      assert.equal(result.quality.policy.tolerance,.2);
      assert.equal(result.quality.policy.maxCandidateChecks,1000000000);
      assert.equal(result.checks.permutationGeometry,true);
      const invalid = await candidate('invalid-work-profile', {workProfile:'unbounded'});
      const row = failure(invalid.result,'AIG_FAST_WORK_PROFILE');
      assert.match(row.details.error.stack,/work_profiles\.mjs/);
    });

    await t.test("modified source model is rejected with original cause and scope", async () => {
      const changed = structuredClone(model);
      changed.edges[0].inverted = !changed.edges[0].inverted;
      await writeJson(join(baselineDirectory, "model.json"), changed);
      const { result } = await candidate("corrupt-model");
      const row = failure(result, "AIG_FAST_BASELINE_ARTIFACT_INVALID");
      assert.match(row.details.error.cause.message, /SHA-256/);
      assert.match(row.details.error.cause.stack, /worker\.mjs/);
      assert.equal(row.details.error.diagnostic.artifact, "shared-blif--abc/model.json");

      // Even a newly hashed model must still project to the frozen DOT request.
      await writeJson(manifestPath, { ...hashes,
        "shared-blif--abc/model.json": sha256(await readFile(join(baselineDirectory, "model.json"))) });
      failure((await candidate("inconsistent-model")).result, "AIG_FAST_BASELINE_REQUEST_MISMATCH");
      await writeFile(join(baselineDirectory, "model.json"), originalModel);
      await writeJson(manifestPath, hashes);
    });

    await t.test("wrong request view and unavailable measurements have explicit failure ownership", async () => {
      failure((await candidate("wrong-view", { viewStyle: "standard" })).result,
        "AIG_FAST_BASELINE_REQUEST_MISMATCH", "prepare-measurement", "standard");
      failure((await candidate("unmeasured", { measurementDirectory: null })).result, "AIG_FAST_MEASUREMENT_UNAVAILABLE");
    });

    await t.test("reference remeasurement mismatch preserves completed candidate evidence", async () => {
      // Coherently rehash a changed oracle to reach the independent remeasurement check.
      // The node measurement is unchanged; only the frozen drawing bounds differ.
      const geometry = JSON.parse(originalGeometry);
      geometry.bounds.width += 1;
      await writeJson(join(baselineDirectory, "geometry.json"), geometry);
      await writeJson(join(baselineDirectory, "outcome.json"), { ...outcome, geometrySha256: hashJson(geometry) });
      await writeJson(manifestPath, { ...hashes,
        "shared-blif--abc/geometry.json": sha256(await readFile(join(baselineDirectory, "geometry.json"))),
        "shared-blif--abc/outcome.json": sha256(await readFile(join(baselineDirectory, "outcome.json"))) });
      const { output, result } = await candidate("changed-reference");
      failure(result, "AIG_FAST_REFERENCE_GEOMETRY_MISMATCH", "reference-validation-cold");
      const preserved = await json(join(output, "candidate_result.json"));
      assert.equal(preserved.timingsMs.layoutWarm.count, 1);
      assert.equal(preserved.checks.sceneSlots, true);
      assert.equal(preserved.geometrySha256, hashJson(await json(join(output, "geometry.json"))));
      assert.ok((await readFile(join(output, "scene.svg"), "utf8")).startsWith("<?xml"));
      assert.ok(!(await readdir(output)).includes("result.json"));
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
