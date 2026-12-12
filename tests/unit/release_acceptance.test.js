import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { pythonCounts, releaseEnvironment, requiredChecks, validateCheck, verifyReceipt } from "../../tools/release_policy.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const commit = "a".repeat(40);
function validReport() {
  const checks = Object.fromEntries(Object.entries(requiredChecks("release")).map(([id, minimum]) =>
    [id, { status: "passed", passed: minimum, skipped: [] }]));
  Object.assign(checks.yosys_workflow_regressions, {
    lanes: { regressions: 4, timing: 4, "analysis-compare": 1, navigation: 6, search: 1 }
  });
  Object.assign(checks.yosys_qa_scenario, { canvasNodes: 7005, exportedNodes: 7005, lod: 3 });
  checks.yosys_adapter.gui = true;
  checks.yosys_qa_history_pages.pages = true;
  checks.live_provider.staleTiming = true;
  checks.mapped.hardInvariants = true;
  for (const id of ["mapped", "benchmark"]) Object.assign(checks[id], { fullNode: true, provider: DEFAULT_LAYOUT_PROVIDER_ID });
  return { schema: 1, mode: "release", platform: "linux", commit, version: "1.2.3", status: "passed", checks };
}
const verify = report => verifyReceipt(report, commit, "1.2.3");

test("daily commands stay independent of the two opt-in release entry points", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url)));
  assert.equal(scripts.test, "node tools/run-unit-tests.mjs");
  assert.doesNotMatch(scripts["test:brief"], /release|yosys/);
  assert.equal(scripts["test:yosys-release"], "node tools/release_acceptance.mjs yosys");
  assert.equal(scripts["test:release"], "node tools/release_acceptance.mjs release");
  assert.ok(!scripts.pretest && !scripts.posttest);
});

test("release mode ignores partial QA selectors, inherited runner filters and relaxed budgets", () => {
  const original = { NGB_YOSYS_BROWSER: "0", NGB_YOSYS_WORKFLOW_LANE: "timing", NGB_QA_ONLY_CAPTION: "1",
    NGB_PROTOCOL_ADAPTERS: "npm", MAPPED_CASE_TIMEOUT_MS: "999999", MAPPED_CASE_ROOT: "other",
    NODE_OPTIONS: "--test-name-pattern=only", NGB_CHROME: "/path/to/chrome" };
  const env = releaseEnvironment(original);
  assert.equal(original.NGB_YOSYS_BROWSER, "0");
  assert.equal(env.NGB_YOSYS_BROWSER, "1"); assert.equal(env.NGB_CHROME, original.NGB_CHROME);
  assert.equal(env.NGB_PROTOCOL_ADAPTERS, "npm,elf,python");
  assert.equal(env.MAPPED_CASE_NO_COLLAPSE, "1");
  for (const key of ["NGB_YOSYS_WORKFLOW_LANE", "NGB_QA_ONLY_CAPTION", "NODE_OPTIONS", "MAPPED_CASE_TIMEOUT_MS", "MAPPED_CASE_ROOT"])
    assert.ok(!Object.hasOwn(env, key), key);
});

test("only complete reports from the same commit, package version and formal release mode pass", () => {
  assert.equal(verify(validReport()), commit);
  for (const change of [{ mode: "yosys" }, { platform: "win32" }, { schema: 0 }, { commit: "b".repeat(40) },
    { version: "1.2.4" }, { status: "running" }, { status: "failed" }]) {
    assert.throws(() => verify({ ...validReport(), ...change }), { code: "release.incomplete" });
  }
  for (const id of Object.keys(requiredChecks("release"))) {
    const report = validReport();
    delete report.checks[id];
    assert.throws(() => verify(report), { code: "release.incomplete" }, id);
    for (const invalid of [{ status: "failed" }, { passed: 0 }, { skipped: ["dependency missing"] }]) {
      assert.throws(() => verify({ ...report, checks: { ...report.checks, [id]: { ...validReport().checks[id], ...invalid } } }),
        { code: "release.incomplete" }, id);
    }
  }
});

test("passing process exit codes cannot mask missing workflows, Canvas, stale timing, or partial host coverage", () => {
  for (const mutate of [
    checks => { delete checks.yosys_workflow_regressions.lanes.search; },
    checks => { checks.yosys_workflow_regressions.lanes.navigation--; },
    checks => { checks.yosys_qa_scenario.lod = 2; },
    checks => { checks.yosys_qa_scenario.canvasNodes = 2000; },
    checks => { checks.yosys_adapter.gui = false; },
    checks => { checks.yosys_qa_history_pages.pages = false; },
    checks => { checks.live_provider.staleTiming = false; },
    checks => { checks.remote_protocol.passed = 1; },
    checks => { checks.mapped.hardInvariants = false; },
    checks => { checks.mapped.fullNode = false; }
  ]) {
    const report = validReport();
    mutate(report.checks);
    assert.throws(() => verify(report), { code: "release.incomplete" });
  }
  const darwin = ["Darwin verifies a live Unix listener with the installed Apple lsof"];
  const result = { status: "passed", passed: 200, skipped: darwin };
  assert.doesNotThrow(() => validateCheck("unit", result, 1));
  assert.throws(() => validateCheck("selection_events", result, 3));
  assert.equal(pythonCounts("Ran 8 tests in 0.029s\n\nOK\n").passed, 8);
  for (const output of ["", "OK", "Ran 8 tests in 1.2s\n\nOK (skipped=1)", "Ran 8 tests in 1.2s\nFAILED"]) {
    assert.throws(() => pythonCounts(output), { code: "release.incomplete" });
  }
});

test("missing formal report fails closed with one bounded diagnostic and no commit on stdout", () => {
  const result = spawnSync(process.execPath, ["tools/release_acceptance.mjs", "verify"], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  const { level, details } = JSON.parse(result.stderr);
  assert.equal(level, "error"); assert.equal(details.stage, "receipt");
  assert.equal(details.operation, "release.verify"); assert.equal(details.code, "release.incomplete");
  assert.match(details.error.stack, /release_acceptance\.mjs/);
  assert.match(details.error.message, /AcceptanceReport/);
});
