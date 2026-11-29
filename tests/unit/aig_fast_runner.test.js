import test from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { runCaseWorker } from "../../tools/research/aig_dot_baseline/worker_runner.mjs";
import { hashJson, sha256 } from "../../tools/research/aig_dot_baseline/validation.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const scope = { id: "adder", viewStyle: "abc" };
const inline = code => () => new Worker(new URL(`data:text/javascript,${encodeURIComponent('import { parentPort } from "node:worker_threads";\n' + code)}`), { type: "module" });
test("candidate Worker keeps original stack/cause and distinct diagnostic operation", async () => {
  const result = await runCaseWorker(scope, { operation: "aig-fast-layout-experiment", codePrefix: "AIG_FAST_EXPERIMENT",
    workerFactory: inline('parentPort.postMessage({type:"failure",error:{name:"Error",message:"bad dag",stack:"Core:3",cause:{message:"input",stack:"Input:8"}}});') });
  const row = JSON.parse(result.logs);
  assert.equal(result.status, "failed");
  assert.equal(row.details.operation, "aig-fast-layout-experiment");
  assert.equal(row.details.code, "AIG_FAST_EXPERIMENT_FAILED");
  assert.equal(row.details.caseId, "adder");
  assert.equal(row.details.viewStyle, "abc");
  assert.equal(row.details.error.stack, "Core:3");
  assert.equal(row.details.error.cause.stack, "Input:8");
});
test("candidate CLI never modifies an existing experiment", async () => {
  const output = await mkdtemp(join(tmpdir(), "aig-fast-runner-"));
  try {
    await writeFile(join(output, "sentinel"), "keep");
    const run = spawnSync(process.execPath, [join(root, "tools/research/aig_fast_layout/run.mjs"), "--baseline", output, "--output", output], { encoding: "utf8" });
    assert.equal(run.status, 1);
    const row = JSON.parse(run.stderr.trim());
    assert.equal(row.details.operation, "aig-fast-layout-run");
    assert.equal(row.details.error.code, "EEXIST");
    assert.deepEqual(await readdir(output), ["sentinel"]);
    assert.equal(await readFile(join(output, "sentinel"), "utf8"), "keep");
  } finally { await rm(output, { recursive: true, force: true }); }
});
test("candidate endpoint CLI accepts the normalized policy identities and logs malformed arguments once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aig-fast-endpoint-args-"));
  const script = join(root, "tools/research/aig_fast_layout/run.mjs");
  const flag = "--dot-corridor-endpoint-policy";
  try {
    await writeFile(join(directory, "sentinel"), "keep");
    for (const policy of ["serialized", "center-fan", "center-clip", "dot-box"]) {
      const run = spawnSync(process.execPath, [script, "--baseline", directory, "--output", directory, flag, policy], { encoding: "utf8" });
      assert.equal(run.status, 1);
      const row = JSON.parse(run.stderr.trim());
      assert.equal(row.details.error.code, "EEXIST", `${policy} must pass argument validation`);
    }
    for (const tail of [[flag, "source-box"], [flag, "unknown"], [flag]]) {
      const run = spawnSync(process.execPath, [script, "--baseline", directory, "--output", join(directory, "new"), ...tail], { encoding: "utf8" });
      assert.equal(run.status, 1);
      const rows = run.stderr.trim().split("\n").map(JSON.parse);
      assert.equal(rows.length, 1);
      const row = rows[0];
      assert.equal(row.details.operation, "aig-fast-layout-run");
      assert.equal(row.details.code, "AIG_FAST_EXPERIMENT_RUN_FAILED");
      assert.match(row.details.error.message, /(?:Invalid argument|Missing argument for):? --dot-corridor-endpoint-policy/);
      assert.match(row.details.error.stack, /aig_fast_layout[\\/]run\.mjs/);
    }
    assert.deepEqual(await readdir(directory), ["sentinel"]);
    assert.equal(await readFile(join(directory, "sentinel"), "utf8"), "keep");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test("endpoint policy reaches the real CLI manifest, Worker layout and permutation checks without changing the default", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aig-fast-endpoint-cli-"));
  const baselineRoot = join(directory, "baseline"), name = "shared-blif--abc", baselineDirectory = join(baselineRoot, name);
  const definition = { id: "shared-blif", viewStyle: "abc" };
  const writeJson = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + "\n");
  const readJson = path => readFile(path, "utf8").then(JSON.parse);
  try {
    await mkdir(baselineDirectory, { recursive: true });
    const baseline = await runCaseWorker({ ...definition, path: "tests/fixtures/aig/shared_cone.blif", format: "blif",
      scope: "whole", root, output: baselineDirectory, repeats: 1, graphvizVersion: "16.1.0" });
    assert.equal(baseline.status, "completed", JSON.stringify(baseline.error));
    const { logs, ...outcome } = baseline;
    assert.equal(logs, "");
    await writeJson(join(baselineDirectory, "outcome.json"), outcome);
    const hashes = {};
    for (const file of await readdir(baselineDirectory)) hashes[`${name}/${file}`] = sha256(await readFile(join(baselineDirectory, file)));
    await writeJson(join(baselineRoot, "artifacts.sha256.json"), hashes);
    await writeJson(join(baselineRoot, "manifest.json"), { schema: "aig-endpoint-runner-fixture.v1" });
    await writeJson(join(baselineRoot, "summary.json"), { sourceTreeSha256: hashJson({}), cases: [{ ...outcome, directory: name }] });
    for (const policy of [undefined, "dot-box"]) {
      const output = join(directory, policy ?? "default");
      const args = [join(root, "tools/research/aig_fast_layout/run.mjs"), "--baseline", baselineRoot, "--output", output,
        "--view", "abc", "--repeats", "1", "--routing-policy", "dot-corridor", "--coordinate-policy", "dot-ns"];
      if (policy) args.push("--dot-corridor-endpoint-policy", policy);
      const run = spawnSync(process.execPath, args, { encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr || run.stdout);
      const manifest = await readJson(join(output, "manifest.json")), summary = await readJson(join(output, "summary.json"));
      assert.equal(manifest.options.dotCorridorEndpointPolicy, policy);
      assert.equal(summary.options.dotCorridorEndpointPolicy, policy);
      const result = summary.cases[0];
      assert.equal(result.status, "completed");
      assert.equal(result.stats.options.dotCorridorEndpointPolicy, policy ?? "center-clip");
      assert.equal(result.checks.permutationGeometry, true);
      assert.equal(result.checks.repeatGeometry, true);
      assert.equal(result.checks.inputImmutable, true);
      const preserved = await readJson(join(output, name, "candidate_result.json"));
      assert.equal(preserved.stats.options.dotCorridorEndpointPolicy, policy ?? "center-clip");
    }
    const invalidOutput = join(directory, "invalid-worker");
    await mkdir(invalidOutput);
    const invalid = await runCaseWorker({ ...definition, baselineDirectory, measurementDirectory: baselineDirectory,
      output: invalidOutput, repeats: 1, routingPolicy: "dot-corridor", dotCorridorEndpointPolicy: "source-box" }, {
      operation: "aig-fast-layout-experiment", codePrefix: "AIG_FAST_EXPERIMENT",
      workerFactory: data => new Worker(new URL("../../tools/research/aig_fast_layout/worker.mjs", import.meta.url), { workerData: data }) });
    assert.equal(invalid.status, "failed");
    assert.equal(invalid.error.code, "AIG_FAST_OPTIONS");
    assert.equal(invalid.failurePhase, "candidate-cold");
    const rows = invalid.logs.trim().split("\n").map(JSON.parse);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.details.operation, "aig-fast-layout-experiment");
    assert.equal(row.details.code, "AIG_FAST_OPTIONS");
    assert.equal(row.details.caseId, definition.id);
    assert.equal(row.details.viewStyle, definition.viewStyle);
    assert.equal(row.details.workerPhase, "candidate-cold");
    assert.equal(row.details.error.diagnostic.dotCorridorEndpointPolicy, "source-box");
    assert.match(row.details.error.stack, /core_graph\.mjs/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
