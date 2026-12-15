import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { NETLIST_STAGES, isStageWorkerSuccess, runStageWorker, stageFailure, stageWorkerResult, validateStageManifest } from "../../tools/test_netlist_stages.mjs";
import { snapshotStageManifest } from "../../tools/netlist_stage_policy.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const tool = fileURLToPath(new URL("../../tools/test_netlist_stages.mjs", import.meta.url));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

function matrix(count = 47) {
  const cases = Array.from({ length: count }, (_, index) => NETLIST_STAGES.map(stage => {
    const name = `case_${index}`;
    return { name, category: "datapath", stage, source: `/rtl/${name}.v`, sourceSha256: "a".repeat(64),
      netlist: `/generated/${name}/${stage}.v`, netlistSha256: "b".repeat(64),
      design: `/generated/${name}/${stage}.json`, designSha256: "c".repeat(64), status: "passed", exitCode: 0 };
  })).flat();
  return { version: 1, top: "tc", complete: true, stages: [...NETLIST_STAGES], expectedDesigns: count, expectedCases: count * 3, cases,
    libraries: [{ path: "/libraries/nangate.lib", sha256: "d".repeat(64) }], yosysPath: "/bin/yosys", yosysSha256: "e".repeat(64) };
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "ngb-stage-runner-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sourcePath = join(directory, "top.v"), libraryPath = join(directory, "library.lib"), yosysPath = join(directory, "yosys-identity");
  const source = "module tc(input [1:0] a,b,output [1:0] y); assign y=a+2'b00; endmodule\n";
  const library = 'library(tiny) { cell(BUF_X1) { area : 1; pin(A) { direction : input; } pin(Z) { direction : output; function : "A"; } } }\n';
  await writeFile(sourcePath, source);
  await writeFile(libraryPath, library);
  await writeFile(yosysPath, "test-only Yosys identity\n");
  const common = {
    ports: { a: { direction: "input", bits: [2, 3] }, b: { direction: "input", bits: [4, 5] }, y: { direction: "output", bits: [6, 7] } },
    netnames: { a: { bits: [2, 3] }, b: { bits: [4, 5] }, y: { bits: [6, 7] } }
  };
  const wordSource = String.raw`module tc(input [1:0] a,b,output [1:0] y);
\$add #(.A_SIGNED(0),.B_SIGNED(0),.A_WIDTH(2),.B_WIDTH(2),.Y_WIDTH(2)) u(.A(a),.B(2'b00),.Y(y));
endmodule`;
  const wordOracle = { ...common, cells: { u: { type: "$add",
    parameters: Object.fromEntries(Object.entries({ A_SIGNED: 0, B_SIGNED: 0, A_WIDTH: 2, B_WIDTH: 2, Y_WIDTH: 2 }).map(([name, value]) => [name, value.toString(2).padStart(32, "0")])),
    port_directions: { A: "input", B: "input", Y: "output" }, connections: { A: [2, 3], B: ["0", "0"], Y: [6, 7] } } } };
  const mappedSource = "module tc(input [1:0] a,b,output [1:0] y); BUF_X1 u0(.A(a[0]),.Z(y[0])); BUF_X1 u1(.A(a[1]),.Z(y[1])); endmodule";
  const mappedOracle = { ...common, cells: Object.fromEntries([0, 1].map(index => [`u${index}`, {
    type: "BUF_X1", parameters: {}, port_directions: { A: "input", Z: "output" }, connections: { A: [2 + index], Z: [6 + index] }
  }])) };
  const cases = [];
  for (const stage of NETLIST_STAGES) {
    const netlist = join(directory, `${stage}.v`), design = join(directory, `${stage}.json`);
    const verilog = stage === "mapped" ? mappedSource : wordSource;
    const json = JSON.stringify({ modules: { tc: stage === "mapped" ? mappedOracle : wordOracle } });
    await writeFile(netlist, verilog); await writeFile(design, json);
    cases.push({ name: "tiny", category: "datapath", stage, source: sourcePath, sourceSha256: sha(source),
      status: "passed", exitCode: 0, netlist, netlistSha256: sha(verilog), design, designSha256: sha(json) });
  }
  const manifest = { version: 1, top: "tc", stages: [...NETLIST_STAGES], complete: true,
    completeFixtureSet: false, expectedDesigns: 1, expectedCases: 3, cases,
    libraries: [{ name: "tiny", path: libraryPath, sha256: sha(library) }],
    yosysPath, yosysSha256: sha(await readFile(yosysPath)) };
  const manifestPath = join(directory, "manifest.json"), report = join(directory, "report.json");
  const save = () => writeFile(manifestPath, JSON.stringify(manifest));
  await save();
  const run = (args = [], env = {}) => {
    const environment = { ...process.env };
    delete environment.NETLIST_STAGE_PROVIDER; delete environment.MAPPED_CASE_PROVIDER;
    return spawnSync(process.execPath, [tool, `--manifest=${manifestPath}`, `--report=${report}`, "--expected-designs=1", ...args],
      { cwd: root, env: { ...environment, ...env }, encoding: "utf8", timeout: 30_000, windowsHide: true });
  };
  return { directory, manifest, manifestPath, report, save, run };
}

test("stage manifest requires exactly 47 identities with all three stages and one RTL per design", () => {
  const manifest = matrix(), knownCases = Array.from({ length: 47 }, (_, index) => `case_${index}`);
  assert.equal(validateStageManifest(manifest, { knownCases }).length, 141);
  const reject = (change, pattern) => {
    const altered = structuredClone(manifest); change(altered);
    assert.throws(() => validateStageManifest(altered, { knownCases }), pattern);
  };
  reject(item => { item.complete = false; }, /incomplete/);
  reject(item => { item.top = "unrelated"; }, /top module differs/);
  reject(item => { item.libraries = []; }, /exactly one mapped library/);
  reject(item => { item.libraries.push(item.libraries[0]); }, /exactly one mapped library/);
  reject(item => { item.libraries[0].sha256 = "invalid"; }, /mapped library identity/);
  reject(item => { item.yosysSha256 = "invalid"; }, /Yosys executable identity/);
  reject(item => { item.cases[0].source = ""; }, /Missing RTL path/);
  reject(item => { item.cases.pop(); }, /Missing stage entries/);
  reject(item => { item.cases[1].stage = "proc"; }, /Duplicate stage/);
  reject(item => { item.cases[1].sourceSha256 = "d".repeat(64); }, /RTL differs between stages/);
  reject(item => { item.cases[1].source = "/different/rtl.v"; }, /RTL differs between stages/);
  reject(item => { item.cases[1].category = "equal"; }, /RTL differs between stages/);
  reject(item => { item.cases[1].netlist = item.cases[0].netlist; }, /Reused stage output/);
  reject(item => { item.cases[1].netlist = item.cases[0].netlist.replace("/proc.v", "/temporary/../proc.v"); }, /Reused stage output/);
  reject(item => { item.cases[1].design = item.cases[0].netlist; }, /Reused stage output/);
  reject(item => { item.cases[1].status = "timeout"; }, /Synthesis failed/);
  reject(item => { item.cases[1].exitCode = 7; }, /Synthesis exit/);
  assert.throws(() => validateStageManifest(manifest, { knownCases: knownCases.slice(1) }), /Case IDs differ/);
  assert.throws(() => validateStageManifest(matrix(1)), /Design count differs/);
  assert.equal(validateStageManifest(matrix(1), { expectedDesigns: 1 }).length, 3);
});

test("worker result acceptance rejects stale scope, incomplete routing and malformed semantic counters", () => {
  const execution = { code: 0, timedOut: false, outputLimited: false };
  const context = { caseName: "tiny", stage: "proc", mode: "bus", provider: DEFAULT_LAYOUT_PROVIDER_ID,
    fileName: "/run/manifest.json", moduleName: "tc", jobId: "0:bus" };
  const metrics = { passed: true, ...context, nodes: 4, edges: 3, violations: 0, layoutStatus: "routed",
    semantics: { ports: 3, portBits: 6, cells: 1, pins: 3, pinBits: 6, assignBits: 0, parameters: 5, physicalTerminals: 6, operators: 1 } };
  assert.equal(isStageWorkerSuccess(execution, metrics, context), true);
  for (const field of Object.keys(context)) {
    assert.equal(isStageWorkerSuccess(execution, { ...metrics, [field]: "old-job" }, context), false, field);
    assert.equal(isStageWorkerSuccess(execution, metrics, { ...context, [field]: undefined }), false, `missing expected ${field}`);
  }
  for (const broken of [null, {}, { passed: true }, { ...metrics, passed: false }, { ...metrics, failure: { details: {} } },
    { ...metrics, layoutStatus: "partial" }, { ...metrics, violations: 1 }, { ...metrics, violations: "0" }]) {
    assert.equal(isStageWorkerSuccess(execution, broken, context), false);
  }
  for (const altered of [{ code: 1 }, { signal: "SIGTERM" }, { timedOut: true }, { outputLimited: true }]) {
    assert.equal(isStageWorkerSuccess({ ...execution, ...altered }, metrics, context), false);
  }
  for (const value of [-1, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1, "2", undefined]) {
    for (const field of ["nodes", "edges"]) assert.equal(isStageWorkerSuccess(execution, { ...metrics, [field]: value }, context), false);
    for (const field of Object.keys(metrics.semantics)) {
      const altered = { ...metrics, semantics: { ...metrics.semantics, [field]: value } };
      assert.equal(isStageWorkerSuccess(execution, altered, context), false, `${field}=${String(value)}`);
    }
  }
  const empty = { ...metrics, nodes: 0, edges: 0, semantics: Object.fromEntries(Object.keys(metrics.semantics).map(field => [field, 0])) };
  assert.equal(isStageWorkerSuccess(execution, empty, context), true, "Expected empty designs retain valid zero counters");
});

test("stage runner follows the product provider, honors explicit overrides and marks focused evidence partial", async t => {
  const f = await fixture(t);
  for (const [args, environment, expected] of [
    [[], {}, DEFAULT_LAYOUT_PROVIDER_ID],
    [[], { NETLIST_STAGE_PROVIDER: "elk-layered" }, "elk-layered"],
    [[`--provider=${DEFAULT_LAYOUT_PROVIDER_ID}`, "--cases=tiny"], { NETLIST_STAGE_PROVIDER: "elk-layered" }, DEFAULT_LAYOUT_PROVIDER_ID]
  ]) {
    const result = f.run(args, environment);
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const report = JSON.parse(await readFile(f.report, "utf8"));
    assert.equal(report.summary.provider, expected);
    assert.equal(report.summary.profiles, 6);
    assert.equal(report.summary.stageInputs, 3);
    assert.equal(report.summary.passed, 6);
    assert.equal(report.summary.failed, 0);
    assert.equal(report.summary.completeFixtureSet, false);
    assert.equal(report.fullGate, false);
    assert.equal(report.originalManifestPath, f.manifestPath);
    assert.notEqual(report.manifestPath, f.manifestPath);
    assert.equal(report.manifestSha256, sha(await readFile(f.manifestPath)));
    assert.equal(sha(await readFile(report.manifestPath)), report.manifestSha256);
    assert.deepEqual(report.summary.byMode, { bus: { profiles: 3, failed: 0 }, bits: { profiles: 3, failed: 0 } });
    assert.deepEqual(report.results.map(row => row.mode), ["bus", "bits", "bus", "bits", "bus", "bits"]);
    for (const row of report.results) {
      assert.equal(row.provider, expected);
      assert.equal(row.metrics.provider, expected);
      assert.equal(row.metrics.violations, 0);
      assert.equal(row.metrics.layoutStatus, "routed");
      assert.ok(row.metrics.rawNodes > 0 && row.metrics.rawEdges > 0);
      assert.ok(row.metrics.semantics.pinBits > 0);
    }
    assert.equal(await readFile(f.report.replace(/\.json$/, ".jsonl"), "utf8"), "");
  }
});

test("stage CLI validates the full manifest before applying a focused selection", async t => {
  const f = await fixture(t);
  f.manifest.cases[2].stage = "coarse"; await f.save();
  const result = f.run(["--cases=tiny"]);
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout, /PASS/);
  const failure = JSON.parse(result.stderr);
  assert.equal(failure.level, "error");
  assert.equal(failure.details.operation, "netlist-stages.verify");
  assert.equal(failure.details.code, "netlist-stages.failed");
  assert.match(failure.details.error.stack, /Duplicate stage tiny\/coarse/);
  const report = JSON.parse(await readFile(f.report, "utf8"));
  assert.equal(report.summary.profiles, 0);
  assert.equal(report.summary.completeFixtureSet, false);
  assert.deepEqual(report.failure, failure);
  assert.deepEqual(JSON.parse((await readFile(f.report.replace(/\.json$/, ".jsonl"), "utf8")).trim()), failure);
});

test("preflight identity failures export the original Process Log record before starting workers", async t => {
  const f = await fixture(t);
  await writeFile(f.manifest.cases[0].source, "changed RTL\n");
  const result = f.run();
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout, /PASS|FAIL tiny/);
  const report = JSON.parse(await readFile(f.report, "utf8"));
  assert.equal(report.summary.profiles, 0);
  assert.equal(report.summary.failed, 1);
  assert.equal(report.failure.details.fileName, f.manifestPath);
  assert.equal(report.failure.details.operation, "netlist-stages.verify");
  assert.equal(report.failure.details.code, "netlist-stages.failed");
  assert.match(report.failure.details.error.message, /RTL hash changed/);
  assert.match(report.failure.details.error.stack, /checkedFile/);
  const lines = (await readFile(f.report.replace(/\.json$/, ".jsonl"), "utf8")).trim().split("\n");
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), report.failure);
});

test("ambiguous duplicate CLI options fail before any matrix worker runs", async t => {
  const f = await fixture(t);
  const result = f.run([`--provider=${DEFAULT_LAYOUT_PROVIDER_ID}`, "--provider=elk-layered"]);
  assert.equal(result.status, 1);
  const report = JSON.parse(await readFile(f.report, "utf8"));
  assert.equal(report.summary.profiles, 0);
  assert.match(report.failure.details.error.message, /Duplicate CLI option/);
  assert.equal(report.failure.details.operation, "netlist-stages.verify");
  assert.equal(report.failure.details.code, "netlist-stages.failed");
});

test("worker hash failures retain stage scope and original error exactly once in report and JSONL", async t => {
  const f = await fixture(t);
  await writeFile(f.manifest.cases[1].netlist, "corrupted netlist\n");
  const result = f.run();
  assert.equal(result.status, 1);
  const report = JSON.parse(await readFile(f.report, "utf8"));
  assert.equal(report.summary.failed, 2);
  assert.equal(report.summary.passed, 4);
  const failures = report.results.filter(row => !row.passed);
  const jsonl = (await readFile(f.report.replace(/\.json$/, ".jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(jsonl.length, 2);
  assert.deepEqual(jsonl, failures.map(row => row.failure));
  for (const row of failures) {
    assert.equal(row.stage, "coarse");
    assert.equal(row.failure.level, "error");
    assert.equal(row.failure.phase, "graph");
    const details = row.failure.details;
    assert.equal(details.operation, "netlist-stages.verify");
    assert.equal(details.code, "netlist-stages.failed");
    assert.equal(details.caseName, "tiny");
    assert.equal(details.stage, "coarse");
    assert.equal(details.mode, row.mode);
    assert.equal(details.provider, DEFAULT_LAYOUT_PROVIDER_ID);
    assert.equal(details.fileName, report.manifestPath);
    assert.match(details.error.message, /Verilog hash changed/);
    assert.match(details.error.stack, /checkedFile/);
    assert.ok(details.jobId);
  }
});

test("full gate cannot bypass the matrix with help, a subset, changed limits or the worker entry", async t => {
  const f = await fixture(t);
  for (const args of [["--full", "--help"], ["--full", "--cases=tiny"], ["--full"], ["--full", "--timeout-ms=1"]]) {
    const result = f.run(args);
    assert.equal(result.status, 1); assert.doesNotMatch(result.stdout, /PASS|FAIL tiny/);
    const report = JSON.parse(await readFile(f.report, "utf8"));
    assert.equal(report.summary.profiles, 0); assert.equal(report.failure.details.fileName, f.manifestPath);
    assert.match(report.failure.details.error.stack, /--full/);
  }
  const bypass = spawnSync(process.execPath, [tool, "--worker", f.manifestPath, "0", "bus", DEFAULT_LAYOUT_PROVIDER_ID, "--full"],
    { cwd: root, encoding: "utf8", timeout: 5000, windowsHide: true });
  assert.equal(bypass.status, 1); assert.equal(JSON.parse(bypass.stderr).details.fileName, f.manifestPath);
  assert.match(JSON.parse(bypass.stderr).details.error.stack, /Invalid worker arguments/);
});

test("missing explicit data logs the original file and ENOENT cause without fallback or workers", async t => {
  const f = await fixture(t); await rm(f.manifestPath);
  const result = f.run(); assert.equal(result.status, 1); assert.doesNotMatch(result.stdout, /PASS|FAIL tiny/);
  const report = JSON.parse(await readFile(f.report, "utf8")), details = report.failure.details;
  assert.equal(details.fileName, f.manifestPath); assert.equal(details.error.code, "NETLIST_STAGE_MANIFEST_MISSING");
  assert.equal(details.error.cause.code, "ENOENT"); assert.match(details.error.cause.stack, /ENOENT/);
  assert.equal(details.operation, "netlist-stages.verify");
  assert.deepEqual(JSON.parse((await readFile(f.report.replace(/\.json$/, ".jsonl"), "utf8")).trim()), report.failure);
});

test("workers use the pinned small manifest after the original is changed", async t => {
  const f = await fixture(t), bytes = await readFile(f.manifestPath);
  const snapshot = await snapshotStageManifest(bytes, { reportPath: f.report });
  await writeFile(f.manifestPath, "changed original manifest");
  assert.equal(snapshot.manifestSha256, sha(bytes)); assert.deepEqual(await readFile(snapshot.manifestPath), bytes);
  const execution = await runStageWorker([snapshot.manifestPath, "0", "bus", DEFAULT_LAYOUT_PROVIDER_ID], { timeoutMs: 45000, cwd: root });
  const metrics = JSON.parse(execution.stdout);
  assert.equal(execution.code, 0); assert.equal(metrics.passed, true); assert.equal(metrics.fileName, snapshot.manifestPath);
});

test("Process Log stage failures preserve causes, sanitize content and isolate job context", () => {
  const cause = new Error("upstream worker rejected an invalid pin");
  const error = new Error("layout rejected the stage", { cause });
  error.code = "UPSTREAM_ERROR";
  const first = stageFailure(error, { caseName: "one", stage: "proc", jobId: "first", sourceText: "private RTL", secret: "secret-value" });
  const second = stageFailure(new Error("other stage"), { caseName: "two", stage: "mapped", jobId: "second" });
  assert.equal(first.details.error.stack, error.stack);
  assert.equal(first.details.error.cause.stack, cause.stack);
  assert.equal(first.details.error.code, "UPSTREAM_ERROR");
  assert.equal(first.details.caseName, "one");
  assert.equal(second.details.caseName, "two");
  assert.equal(second.details.jobId, "second");
  assert.equal(second.details.error.cause, undefined);
  assert.doesNotMatch(JSON.stringify(first), /private RTL|secret-value/);
  error.message = "changed after logging";
  assert.equal(first.details.error.message, "layout rejected the stage");
});

test("malformed or stale worker output preserves original causes under the requested manifest/job scope", () => {
  const context = { caseName: "current", stage: "proc", mode: "bus", provider: DEFAULT_LAYOUT_PROVIDER_ID,
    fileName: "/private/pinned/manifest.json", moduleName: "tc", jobId: "0:bus" };
  const execution = { code: 0, signal: null, timedOut: false, outputLimited: false, elapsedMs: 1, stderr: "", stdout: "invalid JSON" };
  const invalid = stageWorkerResult(execution, context);
  assert.equal(invalid.passed, false); assert.equal(invalid.failure.details.fileName, context.fileName);
  assert.equal(invalid.failure.details.jobId, context.jobId); assert.equal(invalid.failure.details.error.cause.name, "SyntaxError");
  assert.match(invalid.failure.details.error.cause.stack, /JSON.parse|stageWorkerResult/);
  const old = stageFailure(new Error("old scope error", { cause: new Error("original nested cause") }), { ...context, caseName: "old", jobId: "old:bits" });
  const stale = stageWorkerResult({ ...execution, stdout: JSON.stringify({ ...context, caseName: "old", passed: false, failure: old }) }, context);
  assert.equal(stale.failure.details.caseName, "current"); assert.equal(stale.failure.details.jobId, "0:bus");
  assert.match(stale.failure.details.error.cause.stack, /old scope error/);
  assert.equal(stale.failure.details.error.cause.cause.message, "original nested cause");
});

test("stage workers have a bounded timeout without accepting incomplete metrics", async t => {
  const f = await fixture(t);
  const result = await runStageWorker([f.manifestPath, "0", "bus", DEFAULT_LAYOUT_PROVIDER_ID], { timeoutMs: 1, cwd: root });
  assert.equal(result.timedOut, true);
  assert.equal(result.outputLimited, false);
  assert.notEqual(result.code, 0);
  assert.ok(result.elapsedMs < 5000);
  assert.equal(result.stdout, "");
});
