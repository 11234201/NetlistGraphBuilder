import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";

function profile(...args) {
  return spawnSync(process.execPath, ["tools/profile_anchor_layout.mjs", ...args], {
    encoding: "utf8", env: { ...process.env, BENCHMARK_PROVIDER: "" }
  });
}

test("offline layout probes preserve complete output and exclude warmup and nested timing", () => {
  const measured = profile("--cells=32", "--runs=2");
  assert.equal(measured.status, 0, measured.stderr);
  const plain = profile("--cells=32", "--plain");
  assert.equal(plain.status, 0, plain.stderr);
  const report = JSON.parse(measured.stdout);
  const baseline = JSON.parse(plain.stdout);
  assert.equal(report.provider, DEFAULT_LAYOUT_PROVIDER_ID);
  assert.equal(baseline.mainMs, undefined);
  assert.equal(report.rows.length, 2);
  assert.equal(report.totalMs.count, 1);
  assert.equal(report.totalMs.sum, (report.rows[0].totalMs + report.rows[1].totalMs) / 2);
  for (const row of report.rows) {
    assert.equal(row.name, "chain32");
    assert.deepEqual(row.output, baseline.rows[0].output);
    assert.equal(row.stats.expandedNodes, 34);
    assert.equal(row.stats.sweeps, 1);
    assert.equal(row.stats.arcs, 0);
    assert.equal(row.stats.calls.routeEdges, 1);
    assert.equal(row.stats.calls.validateMergeInput, 1);
    assert.ok(row.stats.calls.validateProperGraph >= 2);
    assert.ok(row.stats.nestedMs.validateProperGraph >= 0);
    assert.equal(row.stats.phasesMs.validateProperGraph, undefined);
    assert.equal(row.mainMs, row.totalMs - row.stats.phasesMs.placeNetlistBusJoins);
  }
});

test("mapped probe reports the prepared full graph and preserves explicit provider selection", () => {
  const run = profile("--cases=dp_001", "--provider=" + DEFAULT_LAYOUT_PROVIDER_ID);
  assert.equal(run.status, 0, run.stderr);
  const { provider, rows: [row] } = JSON.parse(run.stdout);
  assert.equal(provider, DEFAULT_LAYOUT_PROVIDER_ID);
  assert.equal(row.name, "dp_001");
  assert.ok(row.stats.expandedNodes >= row.nodes && row.edges > 0);
  assert.ok(row.stats.calls.buildDependencies > 0);
  assert.ok(row.stats.digestBytes.createCanonicalGraph > 0);
});

test("offline layout profiling rejects incomplete selections with a single bounded diagnostic", () => {
  for (const args of [["--cases=missing"], ["--cases=dp_001,dp_001"], ["--runs=0"], ["--provider=invalid"]]) {
    const run = profile(...args);
    assert.equal(run.status, 1);
    assert.equal(run.stdout, "");
    const details = JSON.parse(run.stderr);
    assert.equal(details.operation, "benchmark.layout");
    assert.equal(details.code, "benchmark.layout-failed");
    assert.equal(details.phase, args[0].startsWith("--provider") ? "load" : "options");
    assert.ok(details.error.stack.includes("profile_anchor_layout.mjs"));
  }
});
