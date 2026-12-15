import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { runMultibitWorker } from "../../tools/test-multibit-fixtures.mjs";
import { runStageWorker, stageWorkerResult } from "../../tools/test_netlist_stages.mjs";

const limit = 2 * 1024 * 1024;
const provider = DEFAULT_LAYOUT_PROVIDER_ID;
const suites = [
  { name: "netlist-stages", stderrLimit: 8192, fileName: "manifest.json", jobId: "2:bus",
    run: spawnWorker => runStageWorker(["manifest.json", "2", "bus", provider],
      { timeoutMs: 45000, context: { stage: "mapped", caseName: "test" }, spawnWorker }) },
  { name: "multibit-fixtures", stderrLimit: 16384, fileName: "01_input.v", jobId: "01_input.v:bus:" + provider,
    run: spawnWorker => runMultibitWorker(".", "01_input.v", "bus", provider, 45000, spawnWorker) }
];

function begin(suite) {
  const signals = [];
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(),
    kill(signal) { signals.push(signal); return true; } });
  const result = suite.run(() => child);
  return { child, signals, result };
}

function splitText(stream, text) {
  const bytes = Buffer.from(text);
  for (const byte of bytes) stream.write(Buffer.from([byte]));
}

for (const suite of suites) {
  test(suite.name + " counts UTF-16 units through the last allowed unit across split UTF-8 chunks", async () => {
    const { child, signals, result } = begin(suite);
    const prefix = '{"passed":true,"text":"', suffix = '测🔌"}';
    const value = prefix + "x".repeat(limit - prefix.length - suffix.length) + suffix;
    child.stdout.write(Buffer.from(value.slice(0, -suffix.length)));
    splitText(child.stdout, suffix);
    child.stderr.write("y".repeat(suite.stderrLimit));
    splitText(child.stderr, "测🔌");
    child.emit("close", 0, null);
    const execution = await result;
    assert.deepEqual(signals, []);
    assert.equal(execution.stdout.length, limit);
    assert.ok(execution.stdout === value);
    assert.equal(execution.stderr.length, suite.stderrLimit);
    assert.ok(execution.stderr.endsWith("测🔌"));
    assert.equal(execution.outputLimited, false);
    assert.equal(execution.failure, undefined);
  });

  test(suite.name + " rejects one extra code unit once and discards a valid JSON prefix", async () => {
    const { child, signals, result } = begin(suite);
    child.stdout.write('{"passed":true,"private":"PRIVATE_BODY"}'.padEnd(limit, " "));
    assert.deepEqual(signals, []);
    splitText(child.stdout, "测");
    child.stdout.write("late");
    child.emit("close", 0, null);
    const execution = await result;
    assert.deepEqual(signals, ["SIGKILL"]);
    assert.equal(execution.outputLimited, true);
    assert.equal(execution.timedOut, false);
    assert.equal(execution.stdout, "");
    const row = JSON.parse(JSON.stringify(execution.failure));
    assert.equal(row.level, "error");
    assert.equal(row.phase, "graph");
    assert.equal(row.details.operation, suite.name + ".verify");
    assert.equal(row.details.code, suite.name + ".output-limit");
    assert.equal(row.details.fileName, suite.fileName);
    assert.equal(row.details.jobId, suite.jobId);
    assert.equal(row.details.mode, "bus");
    assert.equal(row.details.provider, provider);
    assert.equal(row.details.error.code, "WORKER_OUTPUT_LIMIT");
    assert.match(row.details.error.stack, /fixture_worker_output/);
    assert.deepEqual(row.details.error.diagnostic, { unit: "UTF-16 code units", limit, observed: limit + 1 });
    assert.doesNotMatch(JSON.stringify(execution), /PRIVATE_BODY/);
    if (suite.name === "netlist-stages") {
      const result = stageWorkerResult(execution, {});
      assert.equal(result.passed, false);
      assert.equal(result.metrics, undefined);
      assert.equal(result.failure, execution.failure);
      assert.equal(result.failure.details.stage, "mapped");
    }
  });

  test(suite.name + " keeps the original pipe failure through child shutdown", async () => {
    const { child, signals, result } = begin(suite);
    child.stdout.write('{"passed":true}');
    child.stdout.emit("error", new Error("pipe read failed", { cause: new Error("original I/O error") }));
    child.emit("error", new Error("secondary shutdown failure"));
    child.emit("close", null, "SIGKILL");
    const execution = await result;
    assert.deepEqual(signals, ["SIGKILL"]);
    assert.equal(execution.stdout, "");
    assert.equal(execution.outputLimited, false);
    assert.equal(execution.failure.details.error.message, "pipe read failed");
    assert.equal(execution.failure.details.error.cause.message, "original I/O error");
    assert.equal(execution.failure.details.jobId, suite.jobId);
  });
}
