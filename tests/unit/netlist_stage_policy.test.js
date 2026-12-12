import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { NETLIST_STAGES, NETLIST_STAGE_MODES, expectedStageProfileSha256, parseStageOptions,
  readStageFixtureNamesSync, resolveStageManifest, stageMatrixEvidence } from "../../tools/netlist_stage_policy.mjs";

const knownCases = readStageFixtureNamesSync();
function fullReport() {
  const manifestPath = "/private/run/manifest.json";
  const results = knownCases.flatMap((caseName, design) => NETLIST_STAGES.flatMap((stage, offset) => NETLIST_STAGE_MODES.map(mode => {
    const manifestIndex = design * 3 + offset, context = { caseName, stage, mode, provider: DEFAULT_LAYOUT_PROVIDER_ID,
      fileName: manifestPath, moduleName: "tc", jobId: `${manifestIndex}:${mode}` };
    return { caseName, stage, mode, provider: context.provider, manifestIndex, passed: true,
      execution: { code: 0, signal: null, timedOut: false, outputLimited: false, elapsedMs: 1 },
      metrics: { ...context, passed: true, nodes: 1, edges: 0, violations: 0, layoutStatus: "routed",
        semantics: { ports: 0, portBits: 0, cells: 0, pins: 0, pinBits: 0, assignBits: 0, parameters: 0, physicalTerminals: 0, operators: 0 } } };
  })));
  return { manifestPath, originalManifestPath: "/pool/manifest.json", manifestSha256: "a".repeat(64), timeoutMs: 45000,
    fullGate: true, strictRouting: true, fullNode: true, fallbackForbidden: true, results,
    summary: { designs: 47, stageInputs: 141, profiles: 282, passed: 282, failed: 0, completeFixtureSet: true,
      fullGate: true, provider: DEFAULT_LAYOUT_PROVIDER_ID,
      byStage: Object.fromEntries(NETLIST_STAGES.map(stage => [stage, { profiles: 94, failed: 0 }])),
      byMode: Object.fromEntries(NETLIST_STAGE_MODES.map(mode => [mode, { profiles: 141, failed: 0 }])) } };
}

test("manifest resolution priority is explicit, environment, checkout, then registered home pool", async t => {
  const directory = await mkdtemp(join(tmpdir(), "ngb-stage-policy-")); t.after(() => rm(directory, { recursive: true, force: true }));
  const cwd = join(directory, "checkout"), home = join(directory, "home");
  const paths = [join(cwd, "explicit.json"), join(cwd, "env.json"), join(cwd, "dc_runs/netlist_stages/manifest.json"),
    join(home, "my_code/netlistGraphBuilder/dc_runs/netlist_stages/manifest.json")];
  for (const path of paths) { await mkdir(dirname(path), { recursive: true }); await writeFile(path, "{}"); }
  const env = { NGB_NETLIST_STAGE_MANIFEST: "env.json" };
  assert.equal(await resolveStageManifest({ manifest: "explicit.json", cwd, home, env }), paths[0]);
  assert.equal(await resolveStageManifest({ cwd, home, env }), paths[1]);
  assert.equal(await resolveStageManifest({ cwd, home, env: {} }), paths[2]);
  await rm(paths[2]); assert.equal(await resolveStageManifest({ cwd, home, env: {} }), paths[3]);
  await assert.rejects(resolveStageManifest({ manifest: "missing.json", cwd, home, env }), error =>
    error.fileName === join(cwd, "missing.json") && error.cause.code === "ENOENT" && /never falls back/.test(error.message));
  await assert.rejects(resolveStageManifest({ cwd, home, env: { NGB_NETLIST_STAGE_MANIFEST: "missing-env.json" } }), error =>
    error.fileName === join(cwd, "missing-env.json") && /never falls back/.test(error.message));
  await rm(paths[3]);
  await assert.rejects(resolveStageManifest({ cwd, home, env: {} }), error => error.fileName === paths[3] &&
    /Register the asset pool once/.test(error.message) && /NGB_NETLIST_STAGE_MANIFEST/.test(error.message) && error.cause.code === "ENOENT");
});

test("full CLI fixes the matrix and deadline while retaining explicit product provider choice", () => {
  const options = parseStageOptions(["--full"], { env: {} });
  assert.equal(options.fullGate, true); assert.equal(options.expectedDesigns, 47); assert.equal(options.timeoutMs, 45000);
  assert.equal(options.providerId, DEFAULT_LAYOUT_PROVIDER_ID);
  assert.equal(parseStageOptions(["--full", "--provider=elk-layered"], { env: {} }).providerId, "elk-layered");
  for (const args of [["--full", "--help"], ["--full", "--cases=one"], ["--full", "--expected-designs=1"],
    ["--full", "--timeout-ms=44999"], ["--full", "--timeout-ms=45001"], ["--full", "--full"], ["--help", "--unknown=x"]])
    assert.throws(() => parseStageOptions(args), /--full|Duplicate|Unknown/);
  assert.equal(parseStageOptions(["--help"], { env: {} }).help, true);
});

test("full evidence validates actual profiles and emits a portable small receipt", () => {
  const report = fullReport(), receipt = stageMatrixEvidence(report, { knownCases });
  assert.equal(receipt.passed, 282); assert.equal(receipt.designs, 47); assert.equal(receipt.stageInputs, 141);
  assert.deepEqual(receipt.caseNames, knownCases); assert.equal(receipt.profileSha256, expectedStageProfileSha256(knownCases));
  assert.equal(receipt.manifestSha256, report.manifestSha256); assert.equal(receipt.timeoutMs, 45000);
  assert.equal(receipt.hardInvariants, true); assert.equal(receipt.fullNode, true); assert.equal(receipt.fullGate, true);
  assert.equal(receipt.results, undefined); assert.equal(receipt.failed, undefined);
  report.results.reverse(); assert.equal(stageMatrixEvidence(report, { knownCases }).profileSha256, receipt.profileSha256);
});

test("summary counts cannot conceal subsets, duplicate profiles, unknown fixtures or wrong stage/mode", () => {
  for (const change of [item => item.results.pop(), item => { item.results[281] = structuredClone(item.results[0]); },
    item => { item.results[0].caseName = "unknown"; }, item => { item.results[0].mode = "collapsed"; },
    item => { item.results[0].stage = "other"; }, item => { item.summary.byMode.bus.profiles = 142; },
    item => { item.summary.byStage.proc.failed = 1; }, item => { item.summary.passed = 281; }, item => { item.summary.completeFixtureSet = false; }]) {
    const altered = fullReport(); change(altered); assert.throws(() => stageMatrixEvidence(altered, { knownCases }));
  }
  assert.throws(() => stageMatrixEvidence(fullReport(), { knownCases: knownCases.slice(1) }), /47 known fixtures/);
  assert.throws(() => stageMatrixEvidence(fullReport(), { knownCases: knownCases.map((name, index) => index ? name : "renamed") }));
  const fake = fullReport(), fakeNames = knownCases.map((name, index) => `invented_${index}`).sort();
  for (const row of fake.results) row.caseName = row.metrics.caseName = fakeNames[Math.floor(row.manifestIndex / 3)];
  fake.profileSha256 = expectedStageProfileSha256(fakeNames);
  assert.throws(() => stageMatrixEvidence(fake, { knownCases }), /Unknown fixture/);
});

test("full evidence rejects missing flags/hash, nondefault release provider and malformed worker execution", () => {
  const changes = [item => { item.fullGate = false; }, item => { item.fullNode = false; }, item => { item.strictRouting = false; },
    item => { item.fallbackForbidden = false; }, item => { item.timeoutMs = 45001; }, item => { item.manifestSha256 = "invalid"; },
    item => { item.summary.provider = "elk-layered"; }, item => { item.results[0].provider = "elk-layered"; },
    item => { item.results[0].passed = false; }, item => { item.results[0].execution.signal = "SIGTERM"; },
    item => { item.results[0].execution.timedOut = true; }, item => { item.results[0].execution.outputLimited = true; },
    item => { item.results[0].execution.code = 7; }, item => { item.results[0].execution.elapsedMs = 45001; },
    item => { item.results[0].metrics.layoutStatus = "partial"; }, item => { item.results[0].metrics.violations = 1; },
    item => { item.results[0].metrics.semantics.cells = "1"; }, item => { item.results[0].metrics.fileName = item.originalManifestPath; },
    item => { item.results[0].metrics.jobId = "other:bus"; }, item => { item.results[0].metrics.moduleName = "wrong"; },
    item => { item.results[0].manifestIndex = 140; }, item => { item.results[0].metrics.failure = { details: {} }; }];
  for (const change of changes) { const altered = fullReport(); change(altered); assert.throws(() => stageMatrixEvidence(altered, { knownCases })); }
  const otherProvider = fullReport(); otherProvider.summary.provider = "elk-layered";
  for (const row of otherProvider.results) row.provider = row.metrics.provider = "elk-layered";
  assert.throws(() => stageMatrixEvidence(otherProvider, { knownCases }));
  assert.equal(stageMatrixEvidence(otherProvider, { knownCases, providerId: "elk-layered" }).provider, "elk-layered");
});
