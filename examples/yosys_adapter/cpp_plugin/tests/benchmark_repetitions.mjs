// Acceptance orchestrator only: every round executes the unchanged benchmark.
// No retries, sample filtering, affinity/priority changes or workload overrides.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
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

function validateProcessTree(sample, lane, stage, coordinatorPid) {
  const label = `${stage}.${lane}`;
  assert.ok(sample && Array.isArray(sample.processes) && sample.processes.length > 0, `${label} requires raw process samples`);
  assert.ok(Number.isSafeInteger(sample.totalRssKiB) && sample.totalRssKiB > 0, `${label} total RSS must be a positive safe integer`);
  const processes = new Map();
  let total = 0;
  for (const process of sample.processes) {
    assert.ok(process && typeof process === "object" && !Array.isArray(process), `${label} process row is invalid`);
    assert.ok(Number.isSafeInteger(process.pid) && process.pid > 0, `${label} process PID is invalid`);
    assert.ok(Number.isSafeInteger(process.parentPid) && process.parentPid >= 0 && process.parentPid !== process.pid,
      `${label} process parent PID is invalid`);
    assert.ok(!processes.has(process.pid), `${label} repeats a process PID`);
    assert.ok(typeof process.command === "string" && process.command.trim().length > 0, `${label} process command is missing`);
    assert.ok(Number.isSafeInteger(process.rssKiB) && process.rssKiB >= 0, `${label} process RSS is invalid`);
    processes.set(process.pid, process);
    total += process.rssKiB;
    assert.ok(Number.isSafeInteger(total), `${label} process RSS sum exceeds safe integer bounds`);
  }
  assert.equal(sample.totalRssKiB, total, `${label} total RSS must equal the complete raw process sum`);
  const roots = [...processes.values()].filter(process => !processes.has(process.parentPid));
  assert.equal(roots.length, 1, `${label} must contain one complete owned process tree`);
  const rootProcess = roots[0];
  assert.ok(rootProcess.parentPid > 0 && rootProcess.rssKiB > 0, `${label} provider root must be live and owned`);
  if (coordinatorPid !== undefined) assert.equal(rootProcess.parentPid, coordinatorPid, `${label} root does not belong to this benchmark process`);
  const children = new Map();
  for (const process of processes.values()) {
    if (!children.has(process.parentPid)) children.set(process.parentPid, []);
    children.get(process.parentPid).push(process.pid);
  }
  const reached = new Set(), pending = [rootProcess.pid];
  while (pending.length) {
    const pid = pending.pop();
    assert.ok(!reached.has(pid), `${label} process tree contains a cycle`);
    reached.add(pid);
    pending.push(...(children.get(pid) || []));
  }
  assert.equal(reached.size, processes.size, `${label} process samples contain disconnected or cyclic members`);
  return { processes, rootProcess, total };
}

// ps comm truncates Linux executable names to TASK_COMM_LEN - 1 bytes.
const commandName = path => Buffer.from(basename(path)).subarray(0, 15).toString("utf8");

function validateMemorySamples(report, coordinatorPid, pythonBinary) {
  if (coordinatorPid !== undefined) assert.ok(Number.isSafeInteger(coordinatorPid) && coordinatorPid > 0, "Benchmark coordinator PID is invalid");
  assert.ok(typeof report.binary === "string" && report.binary.length > 0, "The sampled Yosys binary is missing");
  const yosysCommand = commandName(report.binary);
  let previous;
  const rssTargets = {};
  for (const stage of ["rssAfterWarmup", "rssAfterPublication"]) {
    const cpp = validateProcessTree(report[stage]?.cpp, "cpp", stage, coordinatorPid);
    const python = validateProcessTree(report[stage]?.python, "python", stage, coordinatorPid);
    assert.equal(cpp.rootProcess.command, yosysCommand, `${stage} C++ tree must contain the actual Yosys host root`);
    assert.equal(python.rootProcess.command, commandName(pythonBinary), `${stage} Python tree must contain the actual interpreter root`);
    assert.equal(cpp.rootProcess.parentPid, python.rootProcess.parentPid, `${stage} providers must belong to the same benchmark process`);
    assert.ok([...python.processes.keys()].every(pid => !cpp.processes.has(pid)), `${stage} provider process trees must not overlap`);
    const yosysChildren = [...python.processes.values()].filter(process => process.parentPid === python.rootProcess.pid &&
      process.command === yosysCommand && process.rssKiB > 0);
    assert.equal(yosysChildren.length, 1, `${stage} Python RSS must include its live persistent Yosys child`);
    const identity = { cppPid: cpp.rootProcess.pid, pythonPid: python.rootProcess.pid, yosysPid: yosysChildren[0].pid,
      coordinatorPid: cpp.rootProcess.parentPid };
    if (previous) assert.deepEqual(identity, previous, "Both RSS samples must retain the same provider roots and persistent Yosys child");
    previous = identity;
    rssTargets[stage] = { cppTotalRssKiB: cpp.total, pythonTotalRssKiB: python.total, meetsStrictTarget: cpp.total < python.total };
  }
  return { rssTargets, meetsRssTarget: Object.values(rssTargets).every(sample => sample.meetsStrictTarget) };
}

export function isBenchmarkBatchSuccessful(rounds) {
  return Array.isArray(rounds) && rounds.length === requiredRounds && Array.from(rounds).every((row, index) =>
    row && row.round === index + 1 && row.meetsStrictTarget === true && row.meetsRssTarget === true);
}

export function validateBenchmarkReport(report, { coordinatorPid, pythonBinary = "python3" } = {}) {
  assert.equal(report.status, "measured", "The original benchmark must finish successfully");
  assert.equal(report.count, 1024); assert.equal(report.iterations, 20);
  assert.equal(report.percentileMethod, "nearest-rank");
  assert.deepEqual(report.preparedRevision, { cpp: 16, python: 16 });
  assert.equal(report.retention.cpp, 16); assert.equal(report.retention.python, 16);
  assert.equal(report.retention.cppByteBudget, 1073741824);
  assert.ok(Number.isSafeInteger(report.canonicalPayloadBytes) && report.canonicalPayloadBytes > 0);
  assert.ok(Array.isArray(report.shutdown) && report.shutdown.length === 2, "Both providers must report exactly one shutdown");
  for (const lane of ["cpp", "python"]) {
    for (const category of ["queryMs", "publishMs"]) {
      const samples = report.samples[lane][category];
      assert.ok(Array.isArray(samples) && samples.length === 20, "Every raw sample is retained");
      for (const value of samples) assert.ok(Number.isFinite(value) && value > 0);
      assert.equal(report.metrics[lane][category].p50, nearestRank(samples, .5));
      assert.equal(report.metrics[lane][category].p95, nearestRank(samples, .95));
    }
    assert.ok(Number.isSafeInteger(report.metrics[lane].payloadBytes) && report.metrics[lane].payloadBytes > 0);
    const shutdown = report.shutdown.find(row => row?.lane === lane);
    assert.ok(shutdown, `Missing ${lane} shutdown`);
    assert.equal(shutdown.status, "fulfilled"); assert.equal(shutdown.code, 0); assert.equal(shutdown.signal, null);
  }
  const memory = validateMemorySamples(report, coordinatorPid, pythonBinary);
  assert.ok(Array.isArray(report.loadSamples) && report.loadSamples.length >= 4);
  for (const row of report.loadSamples) {
    assert.ok(Array.isArray(row?.loadAverage) && row.loadAverage.length === 3);
    for (const value of row.loadAverage) assert.ok(Number.isFinite(value) && value >= 0);
  }
  const cpp = report.metrics.cpp.queryMs.p50, python = report.metrics.python.queryMs.p50;
  const reduction = 1 - cpp / python;
  assert.equal(report.queryLatencyReduction, reduction);
  // The user's follow-up requires strictly greater than 50% in every round.
  // Do not average rounds or use the benchmark's rounded display to pass.
  return { cppP50Ms: cpp, pythonP50Ms: python, reduction, meetsStrictTarget: cpp < python * .5, ...memory };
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
      resolve({ code, signal, forced, stdout, failure, coordinatorPid: child.pid });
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
    criterion: "All five consecutive complete rounds must have C++ query p50 < Python query p50 * 0.5 and process-tree total RSS strictly C++ < Python after both warmup and publication; no retry or filtered sample",
    command: [process.execPath, benchmark], binary: process.env.NGB_YOSYS_BINARY || "yosys",
    pythonBinary: process.env.NGB_PYTHON || "python3", plugin, ...fingerprints, rounds: [] };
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
        signal: execution.signal, forced: execution.forced, coordinatorPid: execution.coordinatorPid,
        stdoutLog: `round-${round}.stdout.log`, stderrLog: `round-${round}.stderr.log` };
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
      // Keep the original artifact identity even if JSON/schema/RSS validation
      // rejects it. A failed gate must retain the evidence that caused failure.
      Object.assign(row, { originalReport: artifact, originalReportSha256: await digest(artifact) });
      const original = JSON.parse(await readFile(artifact, "utf8"));
      Object.assign(row, {
        inputSha256: await digest(join(resultDirectory, "input.v")), canonicalPayloadBytes: original.canonicalPayloadBytes,
        metrics: original.metrics, loadSamples: original.loadSamples, rssAfterWarmup: original.rssAfterWarmup, rssAfterPublication: original.rssAfterPublication });
      assert.equal(original.binary, report.binary, "Unexpected Yosys binary in the original benchmark");
      assert.equal(await realpath(original.plugin), plugin, "Unexpected plugin in the original benchmark");
      Object.assign(row, validateBenchmarkReport(original, { coordinatorPid: execution.coordinatorPid, pythonBinary: report.pythonBinary }));
      const payload = JSON.stringify([row.inputSha256, row.canonicalPayloadBytes, row.metrics.cpp.payloadBytes, row.metrics.python.payloadBytes]);
      if (fixedPayload === undefined) fixedPayload = payload; else assert.equal(payload, fixedPayload, "Input or payload size changed between consecutive rounds");
      await verifyInputs();
      await save();
      console.log(JSON.stringify({ event: "benchmark-round-completed", round: index, cppP50Ms: row.cppP50Ms,
        pythonP50Ms: row.pythonP50Ms, reduction: row.reduction, meetsStrictTarget: row.meetsStrictTarget,
        rssTargets: row.rssTargets, meetsRssTarget: row.meetsRssTarget }));
    }
    report.status = isBenchmarkBatchSuccessful(report.rounds) ? "passed" : "failed";
    if (report.status !== "passed") failure = new Error("At least one of the five consecutive rounds failed the strict query p50 or warmup/publication RSS target");
  } catch (error) {
    failure = error; report.status = "failed";
  } finally {
    report.finishedAt = new Date().toISOString();
    if (failure) report.diagnostic = { operation: "benchmark.repetitions", code: "benchmark.repetition-failed", outcome: "batch-failed-no-retry",
      error: { name: failure.name, message: redact(failure.message), stack: redact(failure.stack) } };
    await save();
    console.log(JSON.stringify({ event: "benchmark-five-round-acceptance", status: report.status, directory,
      reductions: report.rounds.map(row => row.reduction), rssTargets: report.rounds.map(row => row.rssTargets),
      completedRounds: report.rounds.filter(row => row.meetsStrictTarget !== undefined && row.meetsRssTarget !== undefined).length }));
  }
  if (failure) throw failure;
  return report;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await runBenchmarkRepetitions();
