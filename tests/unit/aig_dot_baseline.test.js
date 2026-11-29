import test from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { runCaseWorker } from "../../tools/research/aig_dot_baseline/worker_runner.mjs";
import { verifyGeometry, verifyScene } from "../../tools/research/aig_dot_baseline/validation.mjs";
import { loadExternalCorpus } from "../../tools/research/aig_dot_baseline/corpus.mjs";
import { createAigScene } from "../../src/domains/aig/aig_scene.js";
import { analyzeAig } from "../../src/domains/aig/aig_analysis.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const scope = { id: "fixture", viewStyle: "abc" };
const inline = code => () => new Worker(new URL(`data:text/javascript,${encodeURIComponent('import { parentPort } from "node:worker_threads";\n' + code)}`), { type: "module" });

test("baseline Worker failure preserves cause, original stack and scope in JSONL", async () => {
  const result = await runCaseWorker(scope, { workerFactory: inline(`
    parentPort.postMessage({type:"phase",sequence:1,phase:"layout-warm-2"});
    parentPort.postMessage({type:"failure",error:{name:"LayoutError",message:"intentional",stack:"OriginalWorker:42",cause:{name:"Error",message:"upstream",stack:"Upstream:7"}}});
    parentPort.postMessage({type:"failure",error:{message:"duplicate"}});
  `) });
  assert.equal(result.status, "failed");
  const rows = result.logs.trim().split("\n").map(JSON.parse);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].details.operation, "aig-dot-baseline");
  assert.equal(rows[0].details.code, "AIG_BASELINE_FAILED");
  assert.equal(rows[0].details.caseId, "fixture");
  assert.equal(rows[0].details.viewStyle, "abc");
  assert.equal(rows[0].details.workerPhase, "layout-warm-2");
  assert.equal(rows[0].details.error.stack, "OriginalWorker:42");
  assert.equal(rows[0].details.error.cause.stack, "Upstream:7");
});

test("baseline timeout is an explicit failed result and does not contaminate next case", async () => {
  const failed = await runCaseWorker(scope, { timeoutMs: 100, workerFactory: inline("while(true) {}") });
  assert.equal(failed.status, "failed");
  assert.equal(failed.error.code, "AIG_BASELINE_TIMEOUT");
  assert.equal(JSON.parse(failed.logs).details.caseId, "fixture");
  const success = await runCaseWorker({ id: "next", viewStyle: "standard" }, {
    workerFactory: inline('parentPort.postMessage({type:"result",result:{checks:{success:true}}});') });
  assert.equal(success.status, "completed");
  assert.equal(success.logs, "");
  assert.equal(success.id, "next");
});

test("baseline stage budgets reset across calls; stale phase sequences fail explicitly", async () => {
  const stages = await runCaseWorker(scope, { timeoutMs: 1000, workerFactory: inline(`
    parentPort.postMessage({type:"phase",sequence:1,phase:"layout-cold"});
    setTimeout(()=>{parentPort.postMessage({type:"phase",sequence:2,phase:"layout-warm-1"});
      setTimeout(()=>parentPort.postMessage({type:"result",result:{}}),600);},600);
  `) });
  assert.equal(stages.status, "completed");
  const stale = await runCaseWorker(scope, { workerFactory: inline('parentPort.postMessage({type:"phase",sequence:0,phase:"stale"});') });
  assert.equal(stale.error.code, "AIG_BASELINE_PROTOCOL");
});

test("baseline cancellation logs no error and failed sink cannot replace original error", async () => {
  const controller = new AbortController();
  controller.abort();
  const cancelled = await runCaseWorker(scope, { signal: controller.signal, workerFactory() { throw new Error("must not start"); } });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.logs, "");
  const error = new Error("original worker creation error");
  const result = await runCaseWorker(scope, { workerFactory() { throw error; }, log: { append() { throw new Error("sink"); }, toJsonLines() { throw new Error("sink export"); } } });
  assert.equal(result.error.message, error.message);
  assert.equal(result.error.stack, error.stack);
});

test("real production pipeline captures deterministic curves and negative controls reject corruption", async () => {
  const output = await mkdtemp(join(tmpdir(), "aig-dot-baseline-test-"));
  try {
    const result = await runCaseWorker({ id: "shared-blif", path: "tests/fixtures/aig/shared_cone.blif", format: "blif", scope: "whole",
      viewStyle: "abc", root, output, repeats: 1, graphvizVersion: "16.1.0" });
    assert.equal(result.status, "completed", JSON.stringify(result.error));
    assert.equal(result.checks.permutationGeometry, true);
    assert.equal(result.checks.scenePolarity, true);
    assert.equal(result.timingsMs.engineWarm.count, 1);
    const model = JSON.parse(await readFile(join(output, "model.json"), "utf8"));
    const geometry = JSON.parse(await readFile(join(output, "geometry.json"), "utf8"));
    const svg = await readFile(join(output, "scene.svg"), "utf8");
    assert.match(svg, /xmlns="http:\/\/www.w3.org\/2000\/svg"/);
    assert.match(svg, /stroke-dasharray="5 4"/);
    const missing = structuredClone(geometry); missing.edges.pop();
    assert.throws(() => verifyGeometry(model, missing, "abc"), /Edge identity mismatch/);
    const wrong = structuredClone(geometry); wrong.edges[0].target = "wrong";
    assert.throws(() => verifyGeometry(model, wrong, "abc"), /Wrong edge target/);
    const noArrow = structuredClone(geometry); noArrow.edges[0].arrows = [];
    assert.throws(() => verifyGeometry(model, noArrow, "abc"), /Missing curve or arrow/);
    const scene = createAigScene(model, analyzeAig(model), geometry, { viewStyle: "abc" });
    const polarityChanged = structuredClone(model); polarityChanged.edges[0].inverted = !polarityChanged.edges[0].inverted;
    assert.throws(() => verifyScene(polarityChanged, scene), /polarity or target slot/);
  } finally { await rm(output, { recursive: true, force: true }); }
});

test("external corpus resolves relative paths and rejects duplicate or unsafe IDs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aig-dot-corpus-test-"));
  const path = join(directory, "corpus.json");
  try {
    await writeFile(path, JSON.stringify({ cases: [{ id: "adder128", path: "adder.blif", format: "blif", source: { origin: "fixture" } }] }));
    const [entry] = await loadExternalCorpus(path);
    assert.equal(entry.path, join(directory, "adder.blif"));
    assert.equal(entry.source.origin, "fixture");
    await writeFile(path, JSON.stringify({ cases: [entry, entry] }));
    await assert.rejects(loadExternalCorpus(path), /Duplicate corpus id/);
    await writeFile(path, JSON.stringify({ cases: [{ ...entry, id: "../escape" }] }));
    await assert.rejects(loadExternalCorpus(path), /invalid case id/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("capture CLI refuses to overwrite an existing oracle", async () => {
  const output = await mkdtemp(join(tmpdir(), "aig-dot-oracle-test-"));
  try {
    await writeFile(join(output, "sentinel.txt"), "keep");
    const run = spawnSync(process.execPath, [join(root, "tools/research/aig_dot_baseline/run.mjs"), "--output", output], { encoding: "utf8" });
    assert.equal(run.status, 1);
    const logged = JSON.parse(run.stderr.trim());
    assert.equal(logged.details.operation, "aig-dot-baseline-run");
    assert.equal(logged.details.error.code, "EEXIST");
    assert.deepEqual(await readdir(output), ["sentinel.txt"]);
    assert.equal(await readFile(join(output, "sentinel.txt"), "utf8"), "keep");
  } finally { await rm(output, { recursive: true, force: true }); }
});
