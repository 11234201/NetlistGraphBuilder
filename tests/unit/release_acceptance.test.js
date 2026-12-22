import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { browserEvidence, fileIrEvidence, partialFileIrEvidence, selectionEvidence } from "../../tools/release_evidence.mjs";
import { expectedDiagnostics } from "../../tools/release_diagnostic_policy.mjs";
import { pythonCounts, releaseEnvironment, requiredChecks, validateCheck, verifyReceipt } from "../../tools/release_policy.mjs";
import { expectedStageProfileSha256, readStageFixtureNamesSync } from "../../tools/netlist_stage_policy.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const commit = "a".repeat(40);

function onlineRun() {
  const gate = "gate1", moduleName = "core_pipe_large";
  return {
    start: { connected: true, displayed: 1 },
    synthesis: { revisions: [2, 3, 4, 5, 6], passes: ["hierarchy", "proc", "opt", "techmap", "abc_clean"],
      moduleName, available: 6, displayed: 6, rawCells: 3407, wholeNodes: 3547,
      searchFirst: true, backend: "canvas" },
    clicks: [1, 2, 3].map(i => ({ gate: "gate" + i, selected: "gate" + i, ownerSelected: moduleName + "/gate" + i,
      requestId: "click" + i, receiptId: "click" + i,
      revision: 6, side: "single", pageId: "p1", cells: 1, tclMs: 120, ownerMs: 130 + i, hoverQuiet: true })),
    path: { gate, root: gate, from: gate, to: "z", length: 3, revision: 6 },
    switches: [1, 2].map(i => ({ views: ["focused", "bits", "buses", "whole"], revision: 6, root: gate,
      requestId: "view" + i, receiptId: "view" + i, clockBeforeCommit: true, overlap: { panMs: 20, zoomMs: i === 1 ? 40 : null, endMs: 500 } })),
    refresh: { before: 6, available: 7, displayed: 7, notificationMs: 45, cleaned: true,
      pass: { sourcePass: "opt", requestId: "opt-7", receiptId: "opt-7" }, selectionCleared: true,
      overlap: { panMs: 11, zoomMs: 32, endMs: 40 }, refreshInput: { panMs: 80, zoomMs: 100, endMs: 4000 },
      compare: { moduleName, sideA: 6, sideB: 7, single: 7, staleRejected: true, rejectedGate: gate } },
    metrics: { shellMs: 10, wholeTicketMs: 10, passTicketMs: 3, localClockMs: 0.5,
      selectionMs: 133, viewMs: 54000, frameGapMs: 2300 }, pageErrors: []
  };
}

function fileIrRecords() {
  return ["node","python","elf"].flatMap(adapter => {
    const ids = ["private-tab-a","private-tab-b"];
    const clean = () => ({raw:0, uploads:0, leaked:0});
    function row(scenario, done, command, restore, startup, data) {
      const checks = scenario === "standard" ? ["local","pair","cancel","log","close","IR"] : [scenario];
      return {commit, adapter, scenario, checks, failure:null, pageErrors:[], ...data,
        ir:{rawRequests:0, uploads:0, leaked:0, unreadable:0, bytes:17036, cancelledFrames:0,
          channels:{"input-ir":command, "restore-ir":restore, "startup-ir":startup},
          frames:{...done}, completed:{...done}}};
    }
    return [
      row("standard", {netlist:4, liberty:5, auto:3}, 11,1,0, {pages:[...ids],
        large:{sizeBytes:65 * 1024 ** 2, numericRows:100}, transport:{rawRequests:0, irRequests:13, sharedFrames:1}}),
      row("netlist", {netlist:10}, 6,4,0, {phase:"netlist passed", netlist:{...clean(), pages:[...ids], restores:5, frames:10}}),
      row("attachment", {netlist:5, "cell-config":5, timing:8, golden:1, auto:1}, 8,0,12,
        {phase:"attachments passed", attachments:{...clean(), opens:4, closes:4, diagnostics:4,
          commands:{netlist:1, "cell-config":1, timing:4, golden:1, auto:1}, startup:{netlist:4, "cell-config":4, timing:4}}}),
      row("aig", {aig:17, auto:5, level:7}, 17,12,0, {phase:"AIG passed",
        aig:{...clean(), frames:{aig:17, auto:5, level:7}, restores:13, closes:12, diagnostics:adapter === "node" ? 4 : 3}})
    ];
  });
}

function validReport() {
  const checks = Object.fromEntries(Object.entries(requiredChecks("release")).map(([id, minimum]) =>
    [id, { status: "passed", passed: minimum, skipped: [], durationMs: 100 }]));
  for (const id of Object.keys(requiredChecks("yosys"))) checks[id].diagnostics = expectedDiagnostics(id);
  Object.assign(checks.server_file_ir, fileIrEvidence(fileIrRecords(), commit), {diagnostics:expectedDiagnostics("server_file_ir")});
  Object.assign(checks.yosys_workflow_regressions, {
    lanes: {
      regressions: ["busy", "clock", "golden", "golden-rejected"],
      timing: ["reconvergence", "timing-path-wns", "path-svg", "compare-timing"],
      "analysis-compare": ["compare-highlight"],
      navigation: ["pin", "blackbox", "parent", "cancel", "compare-sync", "eviction"],
      search: ["three-roots"]
    }
  });
  Object.assign(checks.yosys_qa_scenario, { canvasNodes: 7005, exportedNodes: 6881, lod: ["overview", "middle", "full"],
    focusedModes: ["bits", "bus"], reconvergence: true, oneToMany: true });
  checks.yosys_adapter.gui = true;
  checks.yosys_adapter.identity = true;
  checks.yosys_qa_helpers_large.verifiedNodes = 6881;
  Object.assign(checks.yosys_qa_online_large, onlineRun());
  checks.yosys_qa_read_selection.recovered = true;
  checks.selection_browser.hosts = ["node", "python", "native"];
  checks.unit.testFiles = 465;
  checks.yosys_qa_history_pages.pages = true;
  checks.live_provider.staleTiming = true;
  checks.mapped.hardInvariants = true;
  for (const id of ["mapped", "benchmark"]) Object.assign(checks[id], { fullNode: true, provider: DEFAULT_LAYOUT_PROVIDER_ID });
  const caseNames = readStageFixtureNamesSync();
  Object.assign(checks.netlist_stages, { designs: 47, stageInputs: 141, profiles: 282, caseNames,
    manifestSha256: "c".repeat(64), profileSha256: expectedStageProfileSha256(caseNames),
    provider: DEFAULT_LAYOUT_PROVIDER_ID, timeoutMs: 45000, completeFixtureSet: true, fullGate: true,
    fullNode: true, hardInvariants: true, strictRouting: true, fallbackForbidden: true,
    byStage: Object.fromEntries(["proc", "coarse", "mapped"].map(stage => [stage, { profiles: 94, failed: 0 }])),
    byMode: { bus: { profiles: 141, failed: 0 }, bits: { profiles: 141, failed: 0 } } });
  return { schema: 4, mode: "release", platform: "linux", commit, version: "1.2.3", status: "passed", checks,
    started: "2026-12-12T02:35:22.077Z", finished: "2026-12-12T02:38:58.569Z",
    tools: { fileIr:"ngb-file-ir/2", node: "v24", python: "3.10", chrome: "Chromium", yosys: "0.53" },
    inputs: { netlistStages: { manifestPath: "/linux/private/snapshot.json", originalManifestPath: "/linux/pool/manifest.json", sha256: "c".repeat(64) } } };
}
const verify = report => verifyReceipt(report, commit, "1.2.3");

test("file IR evidence requires all twelve real runs and drops local identifiers", () => {
  const records = fileIrRecords();
  assert.equal(requiredChecks("release").server_file_ir,12);
  assert.equal(requiredChecks("yosys").server_file_ir,undefined);
  assert.doesNotMatch(JSON.stringify(fileIrEvidence(records, commit)), /private-tab/);
  const cancelled = records[0].ir;
  cancelled.cancelledFrames++;
  cancelled.frames.liberty++;
  cancelled.completed.liberty++;
  cancelled.channels["input-ir"]++;
  assert.equal(fileIrEvidence(records, commit).passed, 12);
  const partial = partialFileIrEvidence((adapter, scenario) => {
    if (adapter === "python") return undefined;
    if (adapter === "elf" && scenario === "attachment") throw new Error("private-JSON");
    const record = records.find(row => row.adapter === adapter && row.scenario === scenario);
    if (adapter === "elf" && scenario === "netlist") return {...record, failure:"private-error"};
    return record;
  }, commit);
  assert.deepEqual([partial.executed, partial.failed, partial.missing], [8,2,4]);
  assert.doesNotMatch(JSON.stringify(partial), /private-/);
  for (const mutate of [
    rows => rows.pop(),
    rows => rows[7] = rows[3],
    rows => rows[0].commit = "b".repeat(40),
    rows => rows[0].failure = "exit after checks",
    rows => rows[0].pages[1] = rows[0].pages[0],
    rows => rows[0].pageErrors.push("crash"),
    rows => rows[0].transport.rawRequests++,
    rows => rows[1].netlist.frames--,
    rows => rows[2].attachments.startup.timing--,
    rows => rows[3].aig.unreadable = true,
    rows => rows[3].aig.frames.level--,
    rows => rows[4].checks.pop(),
    rows => rows[5].phase = "restore Compare",
    rows => rows[6].attachments.leaked = 1,
    rows => rows[7].aig.uploads = 1,
    rows => rows[8].ir.frames.secret = "sensitive"
  ]) {
    const changed = fileIrRecords();
    mutate(changed);
    assert.throws(() => fileIrEvidence(changed, commit), {code:"release.incomplete"});
  }
});

test("portable file IR coverage rejects stale, partial, inconsistent and unscoped receipts", () => {
  assert.equal(verify(validReport()), commit);
  assert.throws(() => verify({...validReport(),schema:3}), {code:"release.incomplete"});
  const old = validReport();
  delete old.tools.fileIr;
  assert.throws(() => verify(old), {code:"release.incomplete"});
  for (const mutate of [
    item => item.passed++,
    item => item.fileIr.executed--,
    item => item.fileIr.commit = "b".repeat(40),
    item => item.fileIr.failed++,
    item => item.fileIr.missing++,
    item => item.fileIr.runs.pop(),
    item => item.fileIr.runs[4] = item.fileIr.runs[0],
    item => item.fileIr.runs[7].adapter = "windows",
    item => item.fileIr.runs[0].details.largeBytes--,
    item => item.fileIr.runs[0].ir.bytes = 0,
    item => item.fileIr.runs[1].ir.channels["restore-ir"]--,
    item => item.fileIr.runs[2].ir.channels["startup-ir"] = 0,
    item => delete item.fileIr.runs[3].ir.frames.aig,
    item => item.fileIr.runs[4].ir.completed.liberty--,
    item => item.fileIr.runs[4].ir.cancelledFrames++,
    item => item.fileIr.runs[5].details.pages = 1,
    item => item.fileIr.runs[6].details.diagnostics--,
    item => delete item.fileIr.runs[7].ir.frames.auto,
    item => item.fileIr.runs[8].ir.untrusted = "raw source",
    ...["leaked", "uploads", "rawRequests", "unreadable"].map(key => item => item.fileIr.runs[8].ir[key]++),
    item => delete item.diagnostics["process/elf-standard/error/liberty.syntax-error"],
    item => item.diagnostics["backend/node-netlist/error/FILE_CHANGED"]++,
    item => item.diagnostics["console/python-aig/error/pageerror"] = 1
  ]) {
    const changed = validReport();
    mutate(changed.checks.server_file_ir);
    assert.throws(() => verify(changed), {code:"release.incomplete"});
  }
});

test("daily commands stay independent of the two opt-in release entry points", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url)));
  assert.equal(scripts.test, "node tools/run-unit-tests.mjs");
  assert.doesNotMatch(scripts["test:brief"], /release|yosys/);
  assert.equal(scripts["test:yosys-release"], "node tools/release_acceptance.mjs yosys");
  assert.equal(scripts["test:release"], "node tools/release_acceptance.mjs release");
  assert.ok(!scripts.pretest && !scripts.posttest);
});

test("Windows preflight uses the snapshot's complete unit runner and propagates failures before packaging", () => {
  const script = readFileSync(new URL("../../tools/build-windows-release.ps1", import.meta.url), "utf8");
  const preflight = script.slice(script.indexOf("if (-not $SkipTests)"), script.indexOf("Reset-BuildPath $packageRoot"));
  assert.match(preflight, /Push-Location -LiteralPath \$repoRoot\s+try \{\s+& node tools\/run-unit-tests\.mjs\s+if \(\$LASTEXITCODE -ne 0\) \{\s+throw /);
  assert.doesNotMatch(preflight, /Get-ChildItem/);
});

test("online large checks require six steps, fresh owner receipts, overlapping input and consistent measurements", () => {
  const id = "yosys_qa_online_large";
  for (const mode of ["yosys", "release"]) assert.equal(requiredChecks(mode)[id], 1);
  assert.deepEqual(browserEvidence(id, [{ ...onlineRun(), localTrace: "private" }]), onlineRun());
  const edge = validReport();
  const online = edge.checks[id];
  online.metrics.viewMs = online.refresh.refreshInput.endMs;
  // Synthesis is timed separately. The notification and end samples may differ by 1 ms.
  online.refresh.overlap.endMs = online.metrics.viewMs + 50;
  online.refresh.notificationMs = online.refresh.overlap.endMs - 1;
  assert.equal(verify(edge), commit);
  const stale = "backend/online/history-rejected/warning/STALE_REVISION";
  const report = validReport();
  assert.equal(report.checks[id].diagnostics[stale], 1);
  delete report.checks[id].diagnostics[stale];
  assert.throws(() => verify(report), /yosys_qa_online_large diagnostics/);
  for (const mutate of [
    ...["error", "failure", "failed", "signal", "cancelled", "todo"].map(key => run => run[key] = true),
    ...["start", "synthesis", "clicks", "path", "switches", "refresh"].map(key => run => delete run[key]),
    ...Object.keys(onlineRun().metrics).map(key => run => delete run.metrics[key]),
    run => run.start.displayed = 6,
    run => run.synthesis.revisions[2] = 3,
    run => run.synthesis.passes[4] = "abc",
    run => run.synthesis.passes.reverse(),
    run => delete run.synthesis.moduleName,
    run => run.synthesis.rawCells = 2000,
    run => run.synthesis.wholeNodes = 2000,
    run => run.synthesis.backend = "svg",
    run => run.clicks[1].receiptId = run.clicks[0].requestId,
    run => run.clicks[1].requestId = run.clicks[1].receiptId = run.clicks[0].requestId,
    run => Object.assign(run.clicks[1], { gate: "gate1", selected: "gate1", ownerSelected: run.clicks[0].ownerSelected }),
    run => run.clicks[1].selected = "wrongGate",
    run => run.clicks[1].ownerSelected = run.clicks[0].ownerSelected,
    run => run.clicks[1].ownerSelected = "another_core/gate2",
    run => delete run.clicks[1].ownerSelected,
    run => run.clicks[1].revision = 5,
    run => run.clicks[1].pageId = "p2",
    run => run.clicks[1].side = "A",
    run => run.clicks[1].hoverQuiet = false,
    run => run.clicks[1].tclMs = 140,
    run => run.path.length = 0,
    run => run.path.from = "unrelated",
    run => run.path.gate = run.path.root = "other",
    run => run.switches.pop(),
    run => delete run.switches[0],
    run => run.switches[0].views.reverse(),
    run => run.switches[0].overlap.panMs = null,
    run => run.switches[1].overlap.panMs = 501,
    run => run.switches[1].receiptId = "view1",
    run => run.switches[1].clockBeforeCommit = false,
    run => run.refresh.before = 7,
    run => run.refresh.pass.sourcePass = "proc",
    run => run.refresh.pass.receiptId = "other",
    run => run.refresh.pass.requestId = run.refresh.pass.receiptId = "",
    run => run.refresh.selectionCleared = false,
    run => run.refresh.notificationMs = run.refresh.overlap.endMs - 2,
    run => run.refresh.overlap.zoomMs = 40,
    run => delete run.refresh.refreshInput,
    run => run.refresh.compare.moduleName = "other/core_pipe_large",
    run => run.refresh.compare.rejectedGate = run.clicks[1].gate,
    run => run.refresh.compare.sideA = 7,
    run => run.refresh.compare.single = 6,
    run => run.refresh.compare.staleRejected = false,
    run => run.refresh.cleaned = false,
    run => run.metrics.viewMs = "0",
    run => run.metrics.viewMs = 0,
    run => run.metrics.viewMs = run.refresh.refreshInput.endMs - 1,
    run => run.switches[1].overlap.endMs = run.metrics.viewMs + 1,
    ...["wholeTicketMs", "passTicketMs", "localClockMs"].flatMap(key => [
      run => run.metrics[key] = 0,
      run => run.metrics[key] = run.metrics.shellMs + 1
    ]),
    run => run.metrics.frameGapMs = -1,
    run => run.metrics.shellMs = Infinity,
    run => run.metrics.selectionMs = 132,
    run => run.start.error = "late error",
    run => run.synthesis.localTrace = "private",
    run => run.clicks[1].leak = true,
    run => run.path.error = "unexpected",
    run => run.switches[0].failure = "late failure",
    run => run.switches[1].overlap.extra = 1,
    run => run.refresh.failure = "refresh",
    run => run.refresh.pass.private = "raw reply",
    run => run.refresh.compare.signal = "SIGTERM",
    run => run.refresh.refreshInput.debug = "private",
    run => run.metrics.extra = 100,
    run => run.pageErrors.push("late browser error")
  ]) {
    const changed = validReport();
    mutate(changed.checks[id]);
    assert.throws(() => browserEvidence(id, [changed.checks[id]]), { code: "release.incomplete" });
    assert.throws(() => verify(changed), { code: "release.incomplete" });
  }
});

test("release mode ignores partial QA selectors, inherited runner filters and relaxed budgets", () => {
  const original = { NGB_YOSYS_BROWSER: "0", NGB_YOSYS_WORKFLOW_LANE: "timing", NGB_QA_ONLY_CAPTION: "1",
    NGB_ADAPTERS:"node", NGB_TEST_NETLIST_IR:"1", NGB_TEST_ATTACHMENT_IR:"1", NGB_TEST_AIG_IR:"1",
    NGB_CHROME_BINARY:"/override", NGB_IR_TARGET:"windows", NGB_FILE_IR_RUNTIME:"/other", NGB_RELEASE_COMMIT:"wrong",
    NGB_PROTOCOL_ADAPTERS: "npm", MAPPED_CASE_TIMEOUT_MS: "999999", MAPPED_CASE_ROOT: "other",
    NGB_LAUNCHER_BIN: "/other/launcher", NGB_RUNTIME: "python", PYTHONOPTIMIZE: "1", PYTHON: "/other/python",
    NETLIST_STAGE_PROVIDER: "elk", NGB_NETLIST_STAGE_MANIFEST: "/fixtures/manifest.json",
    NGB_EVENT_ADAPTERS: "node", NODE_OPTIONS: "--test-name-pattern=only", NGB_CHROME: "/path/to/chrome" };
  const env = releaseEnvironment(original);
  assert.equal(original.NGB_YOSYS_BROWSER, "0");
  assert.equal(env.NGB_YOSYS_BROWSER, "1"); assert.equal(env.NGB_CHROME, original.NGB_CHROME);
  assert.equal(env.NGB_PROTOCOL_ADAPTERS, "npm,elf,python");
  assert.equal(env.NGB_EVENT_ADAPTERS, "node,python,native");
  assert.equal(env.MAPPED_CASE_NO_COLLAPSE, "1");
  assert.equal(env.NGB_NETLIST_STAGE_MANIFEST, original.NGB_NETLIST_STAGE_MANIFEST);
  for (const key of ["NGB_YOSYS_WORKFLOW_LANE", "NGB_QA_ONLY_CAPTION", "NODE_OPTIONS", "MAPPED_CASE_TIMEOUT_MS", "MAPPED_CASE_ROOT",
    "NGB_ADAPTERS", "NGB_TEST_NETLIST_IR", "NGB_TEST_ATTACHMENT_IR", "NGB_TEST_AIG_IR",
    "NGB_CHROME_BINARY", "NGB_IR_TARGET", "NGB_FILE_IR_RUNTIME", "NGB_RELEASE_COMMIT",
    "NGB_LAUNCHER_BIN", "NGB_RUNTIME", "PYTHONOPTIMIZE", "PYTHON", "NETLIST_STAGE_PROVIDER"])
    assert.ok(!Object.hasOwn(env, key), key);
});

test("release verification rejects old receipts, missing channels, extra, misplaced and repeated diagnostics", () => {
  assert.throws(() => verify({ ...validReport(), schema: 2 }), { code: "release.incomplete" });
  const busy = "process/live/busy/warning/provider.busy";
  for (const mutate of [
    d => delete d["console/live/info/closed"],
    d => delete d["backend/launcher/info/terminal"],
    d => delete d["process/live/info/log.ready"],
    d => delete d[busy],
    d => d[busy]++,
    d => { delete d[busy]; d["process/live/busy/error/provider.busy"] = 1; },
    d => { delete d[busy]; d["process/live/warning/provider.busy"] = 1; },
    d => d["backend/launcher/warning/http.403"] = 1,
    d => d["console/live/error/pageerror"] = 1
  ]) {
    const report = validReport();
    mutate(report.checks.live_provider.diagnostics);
    assert.throws(() => verify(report), /live_provider diagnostics/);
  }
  for (const suite of Object.keys(requiredChecks("yosys"))) {
    const report = validReport();
    delete report.checks[suite].diagnostics;
    assert.throws(() => verify(report), /missing diagnostic evidence/);
  }
});

test("Golden rejection requires exactly one source mismatch and rejects generic load failures", () => {
  const prefix = "process/regressions/golden-rejected/error/";
  const expected = prefix + "GOLDEN_SOURCE_MISMATCH";
  for (const mutate of [
    d => delete d[expected],
    d => d[expected]++,
    d => { delete d[expected]; d[prefix + "golden.load-failed"] = 1; }
  ]) {
    const report = validReport();
    const diagnostics = report.checks.yosys_workflow_regressions.diagnostics;
    assert.equal(diagnostics[expected], 1);
    mutate(diagnostics);
    assert.throws(() => verify(report), /yosys_workflow_regressions diagnostics/);
  }
});

test("release receipts require the complete stage matrix rather than mapped47 or a passing aggregate", () => {
  const baseline = validReport();
  assert.equal(requiredChecks("release").netlist_stages, 282);
  assert.equal(requiredChecks("yosys").netlist_stages, undefined, "Standalone QA does not silently acquire the external matrix");
  for (const change of [{ passed: 47 }, { passed: 283 }, { profiles: 281 }, { designs: 46 }, { stageInputs: 140 },
    { completeFixtureSet: false }, { fullGate: false }, { fullNode: false }, { strictRouting: false },
    { fallbackForbidden: false }, { hardInvariants: false }, { provider: "elk" }, { timeoutMs: 45001 },
    { manifestSha256: undefined }, { profileSha256: "0".repeat(64) },
    { caseNames: [...baseline.checks.netlist_stages.caseNames.slice(1), baseline.checks.netlist_stages.caseNames[1]] },
    { byStage: { ...baseline.checks.netlist_stages.byStage, proc: { profiles: 93, failed: 0 } } },
    { byMode: { bus: { profiles: 282, failed: 0 } } },
    { byMode: { bus: { profiles: 141, failed: 0 }, bits: { profiles: 141, failed: 1 } } }]) {
    const report = validReport(); Object.assign(report.checks.netlist_stages, change);
    assert.throws(() => verify(report), { code: "release.incomplete" });
  }
  delete baseline.checks.netlist_stages;
  assert.throws(() => verify(baseline), { code: "release.incomplete" }, "An older release receipt cannot omit the new gate");
  const fake = validReport();
  fake.checks.netlist_stages.caseNames = Array.from({ length: 47 }, (_, index) => "fake_" + String(index).padStart(2, "0"));
  fake.checks.netlist_stages.profileSha256 = expectedStageProfileSha256(fake.checks.netlist_stages.caseNames);
  assert.throws(() => verify(fake), { code: "release.incomplete" }, "Self-consistent arbitrary fixture names do not prove the real 47 inputs");
  for (const input of [undefined, {}, { netlistStages: {} }, { netlistStages: { ...validReport().inputs.netlistStages, sha256: "b".repeat(64) } },
    { netlistStages: { ...validReport().inputs.netlistStages, manifestPath: "" } }]) {
    const report = validReport(); report.inputs = input;
    assert.throws(() => verify(report), { code: "release.incomplete" });
  }
});

test("only complete reports from the same commit, package version and formal release mode pass", () => {
  assert.equal(verify(validReport()), commit);
  for (const change of [{ mode: "yosys" }, { platform: "win32" }, { schema: 0 }, { commit: "b".repeat(40) },
    { version: "1.2.4" }, { status: "running" }, { status: "failed" }, { schema: 1 }, { signal: "SIGTERM" },
    { tools: {} }, { started: undefined }, { finished: undefined }, { finished: "2000-01-01T00:00:00.000Z" }]) {
    assert.throws(() => verify({ ...validReport(), ...change }), { code: "release.incomplete" });
  }
  for (const id of Object.keys(requiredChecks("release"))) {
    const report = validReport();
    delete report.checks[id];
    assert.throws(() => verify(report), { code: "release.incomplete" }, id);
    for (const invalid of [{ status: "failed" }, { passed: 0 }, { skipped: ["dependency missing"] },
      { durationMs: -1 }, { durationMs: undefined }, { failed: 1 }, { cancelled: 1 }]) {
      assert.throws(() => verify({ ...report, checks: { ...report.checks, [id]: { ...validReport().checks[id], ...invalid } } }),
        { code: "release.incomplete" }, id);
    }
  }
});

test("passing process exit codes cannot mask missing workflows, Canvas, stale timing, or partial host coverage", () => {
  for (const mutate of [
    checks => { checks.unexpected = { status: "failed" }; },
    checks => { checks.unit.passed = 1; },
    checks => { checks.unit.testFiles = 1; },
    checks => { checks.selection_events_tcl_e2e.passed = 3; },
    checks => { checks.selection_browser.hosts[2] = "node"; },
    checks => { delete checks.yosys_workflow_regressions.lanes.search; },
    checks => { checks.yosys_workflow_regressions.lanes.navigation.pop(); },
    checks => { checks.yosys_workflow_regressions.lanes.navigation[5] = "pin"; },
    checks => { checks.yosys_qa_scenario.lod = 2; },
    checks => { checks.yosys_qa_scenario.lod[2] = "middle"; },
    checks => { checks.yosys_qa_scenario.focusedModes[1] = "bits"; },
    checks => { checks.yosys_qa_scenario.oneToMany = false; },
    checks => { checks.yosys_qa_scenario.canvasNodes = "Infinity"; },
    checks => { checks.yosys_qa_scenario.canvasNodes = 2000; },
    checks => { checks.yosys_adapter.gui = false; },
    checks => { checks.yosys_adapter.identity = false; },
    checks => { delete checks.yosys_qa_helpers_large.verifiedNodes; },
    checks => { checks.yosys_qa_read_selection.recovered = false; },
    checks => { checks.yosys_qa_history_pages.pages = false; },
    checks => { checks.live_provider.staleTiming = false; },
    checks => { checks.test_trace_projection.passed = 15; }, // Missing the owner pass hold budget check.
    checks => { checks.remote_protocol.passed = 60; }, // Missing all three deferred-navigation scenarios.
    checks => { delete checks.remote_protocol.diagnostics["backend/elf/error/PAGE_NOT_CONNECTED"]; },
    checks => { checks.remote_protocol.diagnostics["backend/npm/error/INVALID_ARGUMENT"] -= 3; }, // Malformed page messages.
    checks => { checks.mapped.hardInvariants = false; },
    checks => { checks.mapped.fullNode = false; }
  ]) {
    const report = validReport();
    mutate(report.checks);
    assert.throws(() => verify(report), { code: "release.incomplete" });
  }
  const darwin = ["Darwin verifies a live Unix listener with the installed Apple lsof"];
  const result = { ...validReport().checks.unit, skipped: darwin };
  assert.doesNotThrow(() => validateCheck("unit", result, 1));
  assert.throws(() => validateCheck("selection_events", result, 3));
  assert.equal(pythonCounts("Ran 8 tests in 0.029s\n\nOK\n").passed, 8);
  for (const output of ["", "OK", "Ran 8 tests in 1.2s\n\nOK (skipped=1)", "Ran 8 tests in 1.2s\nFAILED"]) {
    assert.throws(() => pythonCounts(output), { code: "release.incomplete" });
  }
});

test("release evidence catches browser errors, missing replay diagnostics and incomplete cleanup", () => {
  const reports = ["node", "python", "native"].map(adapter => ({ adapter, replay: "passed", hover: "quiet",
    compareSide: "B", canonicalRange: "a[7:4]", logDetailsAndJsonl: adapter === "node" ? "passed" : "shared" }));
  assert.deepEqual(selectionEvidence(reports), { passed: 3, hosts: ["node", "python", "native"] });
  assert.throws(() => selectionEvidence([{ ...reports[0], logDetailsAndJsonl: "shared" }]), /Incomplete selection/);
  assert.throws(() => selectionEvidence([{ ...reports[1], replay: "failed" }]), /Incomplete selection/);
  const helper = { revisions: [2, 3, 4, 5, 6], pageErrors: [], uiVerified: true, wholeNodes: 6881,
    lowWholeCountRejected: true, cleanupMs: 500 };
  for (const change of [{ uiVerified: false }, { revisions: [2, 4, 5, 6] }, { cleanupMs: 3100 },
    { pageErrors: ["late error"] }, { failure: { message: "injected" } }]) {
    assert.throws(() => browserEvidence("yosys_qa_helpers_large", [{ ...helper, ...change }]), { code: "release.incomplete" });
  }
  const read = { status: "PASS", sourceRevision: 1, pageErrors: [], recoveredSelectedCells: 1,
    ownerFailure: { code: "OBJECT_NOT_FOUND" }, cleanup: { stateRemains: false } };
  assert.equal(browserEvidence("yosys_qa_read_selection", [read]).recovered, true);
  assert.equal(browserEvidence("yosys_qa_read_selection", [{ ...read, cleanup: { stateRemains: true } }]).recovered, false);
  const lanes = Object.entries(validReport().checks.yosys_workflow_regressions.lanes).map(([lane, steps]) =>
    ({ lane, pageErrors: [], stages: steps.map(stepId => ({ stepId, status: "PASS" })) }));
  lanes[0].pageErrors.push("late browser error");
  assert.throws(() => browserEvidence("yosys_workflow_regressions", lanes), /Failed or duplicated/);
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
