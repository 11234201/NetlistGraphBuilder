// Acceptance orchestrator only: every round executes the unchanged benchmark.
// No retries, sample filtering, affinity/priority changes or workload overrides.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../../..", import.meta.url));
const benchmark = join(root, "examples/yosys_adapter/cpp_plugin/tests/benchmark.mjs");
const base = join(root, "dc_runs/phase4_yosys_cpp_plugin");
const requiredRounds = 5, maxRoundMs = 10 * 60 * 1000;
const baselineSources = ["yosys_provider.py", "yosys_dto.py", "yosys_session.py", "snapshot_extension.py", "yosys_trace_projection.py"]
  .map(name => join(root, "examples/yosys_adapter", name));
const redact = value => String(value).replace(/benchmark-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, "[redacted]");

async function digest(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
const nearestRank = (values, percentile) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * percentile) - 1];

export function validateBenchmarkReport(report) {
  assert.equal(report.status, "measured", "The original benchmark must finish successfully");
  assert.equal(report.count, 1024); assert.equal(report.iterations, 20);
  assert.equal(report.percentileMethod, "nearest-rank");
  assert.deepEqual(report.preparedRevision, { cpp: 16, python: 16 });
  assert.equal(report.retention.cpp, 16); assert.equal(report.retention.python, 16);
  assert.equal(report.retention.cppByteBudget, 1073741824);
  assert.ok(Number.isSafeInteger(report.canonicalPayloadBytes) && report.canonicalPayloadBytes > 0);
  for (const lane of ["cpp", "python"]) {
    for (const category of ["queryMs", "publishMs"]) {
      const samples = report.samples[lane][category];
      assert.equal(samples.length, 20, "Every raw sample is retained");
      assert.ok(samples.every(value => Number.isFinite(value) && value > 0));
      assert.equal(report.metrics[lane][category].p50, nearestRank(samples, .5));
      assert.equal(report.metrics[lane][category].p95, nearestRank(samples, .95));
    }
    assert.ok(Number.isSafeInteger(report.metrics[lane].payloadBytes) && report.metrics[lane].payloadBytes > 0);
    const shutdown = report.shutdown.find(row => row.lane === lane);
    assert.equal(shutdown.status, "fulfilled"); assert.equal(shutdown.code, 0); assert.equal(shutdown.signal, null);
    assert.ok(report.rssAfterWarmup[lane].totalRssKiB > 0 && report.rssAfterPublication[lane].totalRssKiB > 0);
  }
  assert.ok(report.rssAfterWarmup.python.processes.length >= 2, "Python RSS includes its persistent Yosys child");
  assert.ok(report.loadSamples.length >= 4 && report.loadSamples.every(row => row.loadAverage.length === 3));
  const cpp = report.metrics.cpp.queryMs.p50, python = report.metrics.python.queryMs.p50;
  const reduction = 1 - cpp / python;
  assert.equal(report.queryLatencyReduction, reduction);
  // The user's follow-up requires strictly greater than 50% in every round.
  // Do not average rounds or use the benchmark's rounded display to pass.
  return { cppP50Ms: cpp, pythonP50Ms: python, reduction, meetsStrictTarget: cpp < python * .5 };
}

function executeRound(directory, round) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [benchmark], { cwd: root, env: process.env,
      detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", bytes = 0, failure, forced = false, forceTimer;
    const terminate = reason => {
      failure ||= reason;
      try { process.kill(-child.pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") failure ||= error; }
      forceTimer ||= setTimeout(() => { forced = true; try { process.kill(-child.pid, "SIGKILL"); } catch {} }, 10000);
    };
    const append = (part, errorStream) => {
      bytes += part.length;
      if (bytes > 5 * 1024 * 1024) { terminate(new Error("Benchmark round exceeded its diagnostic byte budget")); return; }
      if (errorStream) stderr += part.toString(); else stdout += part.toString();
    };
    child.stdout.on("data", part => append(part, false)); child.stderr.on("data", part => append(part, true));
    child.once("error", error => { failure = error; });
    const timer = setTimeout(() => terminate(new Error("Benchmark round exceeded the ten-minute execution budget")), maxRoundMs);
    child.once("close", async (code, signal) => {
      clearTimeout(timer); clearTimeout(forceTimer);
      // The process group contains only this round and its owned providers. A
      // failed coordinator must not leave the Python HTTP server orphaned.
      if (code !== 0 || signal || failure) {
        try { process.kill(-child.pid, "SIGTERM"); } catch {}
        failure ||= new Error("Original benchmark exited unsuccessfully");
        // The coordinator may have failed before its own finally ran. Its
        // dedicated session contains no unrelated processes; reap survivors.
        try { process.kill(-child.pid, "SIGKILL"); } catch {}
      }
      try {
        await writeFile(join(directory, `round-${round}.stdout.log`), redact(stdout));
        await writeFile(join(directory, `round-${round}.stderr.log`), redact(stderr));
      } catch (error) { failure ||= error; }
      resolve({ code, signal, forced, stdout, failure });
    });
  });
}

export async function runBenchmarkRepetitions() {
  assert.equal(process.platform, "linux", "This optional provider acceptance lane runs on Linux");
  assert.ok(process.env.NGB_YOSYS_PLUGIN && isAbsolute(process.env.NGB_YOSYS_PLUGIN), "Set an absolute NGB_YOSYS_PLUGIN for reproducible evidence");
  const plugin = await realpath(process.env.NGB_YOSYS_PLUGIN);
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, "repetitions-"));
  const baselineSha256 = Object.fromEntries(await Promise.all(baselineSources.map(async path => [relative(root, path), await digest(path)])));
  const fingerprints = { benchmarkSha256: await digest(benchmark), pluginSha256: await digest(plugin), baselineSha256 };
  const verifyInputs = async () => {
    assert.equal(await realpath(process.env.NGB_YOSYS_PLUGIN), plugin, "Plugin argument changed its resolved target during this batch");
    assert.equal(await digest(benchmark), fingerprints.benchmarkSha256, "Benchmark changed during this batch");
    assert.equal(await digest(plugin), fingerprints.pluginSha256, "Plugin changed during this batch");
    for (const [path, expected] of Object.entries(baselineSha256)) assert.equal(await digest(join(root, path)), expected, "Python baseline changed during this batch");
  };
  const report = { status: "running", startedAt: new Date().toISOString(), requiredRounds,
    criterion: "All five consecutive complete rounds must have C++ query p50 < Python query p50 * 0.5; no retry or filtered sample",
    command: [process.execPath, benchmark], binary: process.env.NGB_YOSYS_BINARY || "yosys", plugin, ...fingerprints, rounds: [] };
  const save = () => writeFile(join(directory, "acceptance.json"), JSON.stringify(report, null, 2));
  let failure;
  try {
    await save();
    let fixedPayload;
    for (let index = 1; index <= requiredRounds; ++index) {
      const round = String(index).padStart(2, "0"), startedAt = new Date().toISOString();
      console.log(JSON.stringify({ event: "benchmark-round-started", round: index, startedAt }));
      await verifyInputs();
      const execution = await executeRound(directory, round);
      const row = { round: index, startedAt, finishedAt: new Date().toISOString(), exitCode: execution.code,
        signal: execution.signal, forced: execution.forced, stdoutLog: `round-${round}.stdout.log`, stderrLog: `round-${round}.stderr.log` };
      report.rounds.push(row);
      if (execution.failure) throw execution.failure;
      const records = execution.stdout.split("\n").flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } })
        .filter(row => row.event === "yosys-cpp-benchmark");
      assert.equal(records.length, 1, "Exactly one original benchmark result is required");
      assert.equal(records[0].status, "measured");
      const resultDirectory = await realpath(records[0].output), inside = relative(await realpath(base), resultDirectory);
      assert.ok(inside && !inside.startsWith("..") && !isAbsolute(inside), "Benchmark evidence must stay inside the project output directory");
      const artifact = join(resultDirectory, "benchmark.json");
      assert.ok((await stat(artifact)).size <= 2 * 1024 * 1024, "Benchmark report exceeds its read budget");
      const original = JSON.parse(await readFile(artifact, "utf8"));
      Object.assign(row, validateBenchmarkReport(original), { originalReport: artifact, originalReportSha256: await digest(artifact),
        inputSha256: await digest(join(resultDirectory, "input.v")), canonicalPayloadBytes: original.canonicalPayloadBytes,
        metrics: original.metrics, loadSamples: original.loadSamples, rssAfterWarmup: original.rssAfterWarmup, rssAfterPublication: original.rssAfterPublication });
      const payload = JSON.stringify([row.inputSha256, row.canonicalPayloadBytes, row.metrics.cpp.payloadBytes, row.metrics.python.payloadBytes]);
      if (fixedPayload === undefined) fixedPayload = payload; else assert.equal(payload, fixedPayload, "Input or payload size changed between consecutive rounds");
      await verifyInputs();
      await save();
      console.log(JSON.stringify({ event: "benchmark-round-completed", round: index, cppP50Ms: row.cppP50Ms,
        pythonP50Ms: row.pythonP50Ms, reduction: row.reduction, meetsStrictTarget: row.meetsStrictTarget }));
    }
    report.status = report.rounds.every(row => row.meetsStrictTarget) ? "passed" : "failed";
    if (report.status !== "passed") failure = new Error("At least one of the five consecutive rounds did not exceed 50% query p50 reduction");
  } catch (error) {
    failure = error; report.status = "failed";
  } finally {
    report.finishedAt = new Date().toISOString();
    if (failure) report.diagnostic = { operation: "benchmark.repetitions", code: "benchmark.repetition-failed", outcome: "batch-failed-no-retry",
      error: { name: failure.name, message: redact(failure.message), stack: redact(failure.stack) } };
    await save();
    console.log(JSON.stringify({ event: "benchmark-five-round-acceptance", status: report.status, directory,
      reductions: report.rounds.map(row => row.reduction), completedRounds: report.rounds.filter(row => row.originalReport).length }));
  }
  if (failure) throw failure;
  return report;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await runBenchmarkRepetitions();
