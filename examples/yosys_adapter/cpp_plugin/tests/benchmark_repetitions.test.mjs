// Pure acceptance-policy tests. No providers, benchmarks or subprocesses run.
import assert from "node:assert/strict";
import test from "node:test";
import { isBenchmarkBatchSuccessful, validateBenchmarkReport } from "./benchmark_repetitions.mjs";

const coordinatorPid = 100;
function fixture() {
  const samples = { cpp: { queryMs: Array(20).fill(20), publishMs: Array(20).fill(5) },
    python: { queryMs: Array(20).fill(50), publishMs: Array(20).fill(25) } };
  const memory = (cppRss, pythonRss) => ({
    cpp: { totalRssKiB: cppRss, processes: [{ pid: 101, parentPid: coordinatorPid, rssKiB: cppRss, command: "yosys" }] },
    python: { totalRssKiB: pythonRss + 4000, processes: [
      { pid: 102, parentPid: coordinatorPid, rssKiB: pythonRss, command: "python3" },
      { pid: 103, parentPid: 102, rssKiB: 4000, command: "yosys" }
    ] }
  });
  return { status: "measured", count: 1024, iterations: 20, binary: "/opt/yosys/bin/yosys", percentileMethod: "nearest-rank",
    preparedRevision: { cpp: 16, python: 16 }, retention: { cpp: 16, python: 16, cppByteBudget: 1073741824 },
    canonicalPayloadBytes: 3150711, samples,
    metrics: Object.fromEntries(Object.entries(samples).map(([lane, sample]) => [lane, {
      queryMs: { p50: sample.queryMs[0], p95: sample.queryMs[0] },
      publishMs: { p50: sample.publishMs[0], p95: sample.publishMs[0] }, payloadBytes: 3215223
    }])),
    shutdown: ["cpp", "python"].map(lane => ({ lane, status: "fulfilled", code: 0, signal: null })),
    rssAfterWarmup: memory(5000, 2000), rssAfterPublication: memory(5500, 2500),
    loadSamples: Array.from({ length: 4 }, () => ({ loadAverage: [0, 0, 0] })),
    queryLatencyReduction: .6, target50PercentMet: true };
}
const validate = report => validateBenchmarkReport(report, { coordinatorPid });
const batch = result => Array.from({ length: 5 }, (_, index) => ({ round: index + 1, ...structuredClone(result) }));

test("full raw process trees and both strict RSS comparisons are preserved in acceptance", () => {
  const report = fixture(), before = JSON.stringify(report);
  const result = validate(report);
  assert.equal(result.meetsStrictTarget, true);
  assert.equal(result.meetsRssTarget, true);
  assert.deepEqual(result.rssTargets, {
    rssAfterWarmup: { cppTotalRssKiB: 5000, pythonTotalRssKiB: 6000, meetsStrictTarget: true },
    rssAfterPublication: { cppTotalRssKiB: 5500, pythonTotalRssKiB: 6500, meetsStrictTarget: true }
  });
  assert.equal(JSON.stringify(report), before, "Validation never rewrites raw evidence");
  assert.equal(isBenchmarkBatchSuccessful(batch(result)), true);
});

test("equal or larger RSS at either time fails even when every query is more than twice as fast", () => {
  for (const stage of ["rssAfterWarmup", "rssAfterPublication"]) {
    for (const excess of [0, 1, 100000]) {
      const report = fixture();
      report[stage].cpp.totalRssKiB = report[stage].cpp.processes[0].rssKiB = report[stage].python.totalRssKiB + excess;
      const before = JSON.stringify(report), result = validate(report);
      assert.equal(result.meetsStrictTarget, true);
      assert.equal(result.meetsRssTarget, false);
      assert.equal(result.rssTargets[stage].meetsStrictTarget, false);
      const rounds = batch(validate(fixture()));
      Object.assign(rounds[2], result);
      assert.equal(isBenchmarkBatchSuccessful(rounds), false, "Other rounds cannot average away an RSS failure");
      assert.equal(JSON.stringify(report), before, "Failed RSS target retains the raw samples and totals");
    }
  }
});

test("exactly fifty percent and one failed round cannot pass or be rounded into success", () => {
  const report = fixture();
  report.samples.cpp.queryMs.fill(25); report.metrics.cpp.queryMs = { p50: 25, p95: 25 };
  report.queryLatencyReduction = .5;
  const result = validate(report);
  assert.equal(report.target50PercentMet, true, "The original benchmark uses its unchanged >= 50% display flag");
  assert.equal(result.meetsStrictTarget, false);
  assert.equal(result.meetsRssTarget, true);
  const rounds = batch(validate(fixture()));
  Object.assign(rounds[0], result);
  assert.equal(isBenchmarkBatchSuccessful(rounds), false);
});

test("a batch requires exactly five consecutive complete rounds and both explicit pass flags", () => {
  const rounds = batch(validate(fixture()));
  const missing = rounds.slice();
  delete missing[2];
  for (const invalid of [null, [], Array(5), missing, rounds.slice(1), [...rounds, { ...rounds[0], round: 6 }],
    rounds.map((row, index) => index === 2 ? { ...row, round: 2 } : row),
    rounds.map((row, index) => index === 2 ? null : row),
    rounds.map((row, index) => index === 2 ? { ...row, meetsRssTarget: undefined } : row),
    rounds.map((row, index) => index === 2 ? { ...row, meetsStrictTarget: "true" } : row)]) {
    assert.equal(isBenchmarkBatchSuccessful(invalid), false);
  }
});

test("RSS evidence requires original process rows, safe numbers and an exact total", () => {
  for (const stage of ["rssAfterWarmup", "rssAfterPublication"]) for (const lane of ["cpp", "python"]) {
    for (const change of [
      sample => { delete sample.processes; }, sample => { sample.processes = []; },
      sample => { sample.processes[0] = null; },
      sample => { sample.totalRssKiB += 1; }, sample => { sample.totalRssKiB = String(sample.totalRssKiB); },
      sample => { sample.processes[0].rssKiB = -1; }, sample => { sample.processes[0].rssKiB = 1.5; },
      sample => { sample.processes[0].rssKiB = NaN; }, sample => { sample.processes[0].rssKiB = Infinity; },
      sample => { sample.processes[0].pid = 0; }, sample => { sample.processes[0].pid = "101"; },
      sample => { sample.processes[0].parentPid = -1; }, sample => { sample.processes[0].parentPid = sample.processes[0].pid; },
      sample => { sample.processes[0].command = ""; }, sample => { sample.processes[0].command = "   "; }
    ]) {
      const report = fixture(); change(report[stage][lane]);
      assert.throws(() => validate(report), undefined, `${stage}.${lane}`);
    }
  }
  const overflow = fixture();
  overflow.rssAfterWarmup.python.processes[0].rssKiB = Number.MAX_SAFE_INTEGER;
  assert.throws(() => validate(overflow), /sum exceeds safe integer bounds/);
});

test("partial, unrelated, duplicated and cyclic process sets cannot masquerade as an owned tree", () => {
  for (const change of [
    sample => { sample.processes.push({ ...sample.processes[0] }); sample.totalRssKiB += sample.processes[0].rssKiB; },
    sample => { sample.processes[1].parentPid = 999; },
    sample => { sample.processes[1].parentPid = sample.processes[1].pid; },
    sample => { sample.processes.push({ pid: 104, parentPid: 105, rssKiB: 0, command: "helper" },
      { pid: 105, parentPid: 104, rssKiB: 0, command: "helper" }); },
    sample => { sample.processes.pop(); sample.totalRssKiB = sample.processes[0].rssKiB; },
    sample => { sample.processes[1].command = "sleep"; },
    sample => { sample.processes[0].parentPid = 999; }
  ]) {
    const report = fixture(); change(report.rssAfterWarmup.python);
    assert.throws(() => validate(report));
  }
  const overlap = fixture();
  overlap.rssAfterWarmup.python.processes[1].pid = overlap.rssAfterWarmup.cpp.processes[0].pid;
  assert.throws(() => validate(overlap), /must not overlap/);
  const wrongHost = fixture(); wrongHost.rssAfterWarmup.cpp.processes[0].command = "sleep";
  assert.throws(() => validate(wrongHost), /actual Yosys host root/);
  const wrongInterpreter = fixture(); wrongInterpreter.rssAfterPublication.python.processes[0].command = "sleep";
  assert.throws(() => validate(wrongInterpreter), /actual interpreter root/);
  const custom = fixture();
  for (const stage of ["rssAfterWarmup", "rssAfterPublication"]) custom[stage].python.processes[0].command = "python3.11";
  assert.equal(validateBenchmarkReport(custom, { coordinatorPid, pythonBinary: "/usr/bin/python3.11" }).meetsRssTarget, true);
});

test("two snapshots must belong to this coordinator and retain the persistent host identities", () => {
  for (const [lane, index] of [["cpp", 0], ["python", 1]]) {
    const report = fixture(); report.rssAfterPublication[lane].processes[index].pid += 1000;
    assert.throws(() => validate(report), /same provider roots and persistent Yosys child/);
  }
  assert.throws(() => validateBenchmarkReport(fixture(), { coordinatorPid: 999 }), /does not belong to this benchmark process/);
  assert.throws(() => validateBenchmarkReport(fixture(), { coordinatorPid: 0 }), /coordinator PID is invalid/);
  const reparented = fixture();
  for (const lane of ["cpp", "python"]) reparented.rssAfterPublication[lane].processes[0].parentPid = 200;
  assert.throws(() => validateBenchmarkReport(reparented), /same provider roots and persistent Yosys child/);
});

test("all descendants contribute RSS while zero-RSS non-provider children remain valid raw samples", () => {
  const report = fixture();
  for (const stage of ["rssAfterWarmup", "rssAfterPublication"]) {
    report[stage].python.processes.push({ pid: 104, parentPid: 103, rssKiB: 1000, command: "helper" });
    report[stage].python.totalRssKiB += 1000;
    report[stage].cpp.processes.push({ pid: 105, parentPid: 101, rssKiB: 0, command: "finished-helper" });
  }
  const result = validate(report);
  assert.equal(result.rssTargets.rssAfterWarmup.pythonTotalRssKiB, 7000);
  assert.equal(result.rssTargets.rssAfterPublication.pythonTotalRssKiB, 7500);
  assert.equal(result.meetsRssTarget, true);
});

test("nearest rank uses the tenth and nineteenth observations after sorting all twenty samples", () => {
  const report = fixture();
  report.samples.cpp.queryMs = Array.from({ length: 20 }, (_, i) => 20 - i);
  report.metrics.cpp.queryMs = { p50: 10, p95: 19 };
  report.queryLatencyReduction = .8;
  assert.equal(validate(report).reduction, .8);
  report.metrics.cpp.queryMs.p95 = 20;
  assert.throws(() => validate(report));
});

test("original workload, raw samples, percentiles, retention and clean-exit guards remain mandatory", () => {
  for (const change of [
    report => { report.status = "failed"; }, report => { report.count = 512; }, report => { report.iterations = 10; },
    report => { report.preparedRevision.cpp = 15; }, report => { report.retention.cpp = 8; },
    report => { report.retention.cppByteBudget *= 2; }, report => { report.samples.cpp.queryMs.pop(); },
    report => { delete report.samples.cpp.queryMs[19]; }, report => { delete report.loadSamples[1]; },
    report => { report.loadSamples[2].loadAverage[0] = NaN; },
    report => { report.shutdown.push({ ...report.shutdown[0], code: 1 }); },
    report => { report.samples.python.publishMs[0] = 0; }, report => { report.metrics.cpp.queryMs.p50 += 1; },
    report => { report.metrics.python.publishMs.p95 += 1; }, report => { report.queryLatencyReduction = .99; },
    report => { report.shutdown[0].status = "rejected"; }, report => { report.shutdown[1].code = 1; },
    report => { report.shutdown[0].signal = "SIGKILL"; }
  ]) {
    const report = fixture(); change(report);
    assert.throws(() => validate(report));
  }
});
