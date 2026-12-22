import { DEFAULT_LAYOUT_PROVIDER_ID } from "../src/layout/providerDefaults.js";
import { diagnosticMismatch } from "./release_diagnostic_policy.mjs";
import { expectedStageProfileSha256, NETLIST_STAGES, NETLIST_STAGE_MODES, readStageFixtureNamesSync } from "./netlist_stage_policy.mjs";

// Each entry is mandatory. The same catalogue validates the portable receipt
// on the packaging machine, where the Linux evidence directories aren't present.
export const workflowLanes = {
  regressions: ["busy", "clock", "golden", "golden-rejected"],
  timing: ["reconvergence", "timing-path-wns", "path-svg", "compare-timing"],
  "analysis-compare": ["compare-highlight"],
  navigation: ["pin", "blackbox", "parent", "cancel", "compare-sync", "eviction"],
  search: ["three-roots"]
};
export const selectionHosts = ["node", "python", "native"];
export const pythonSuites = {
  test_dto_aliases: 4, test_identity_selection: 12, test_trace_projection: 16,
  test_snapshot_extension: 14, yosys_qa_helpers_e2e: 9
};
export const browserSuites = {
  yosys_adapter: 2, yosys_qa_scenario: 2, yosys_workflow_regressions: Object.keys(workflowLanes).length,
  yosys_qa_helpers_large: 1, yosys_qa_history_pages: 1, yosys_qa_read_selection: 1, yosys_qa_online_large: 1
};
const dynamicChecks = {
  ...pythonSuites, ...browserSuites, live_provider: 9, native_events: 1, selection_events: 3,
  selection_events_tcl_e2e: 4, selection_browser: 3, remote_protocol: 69
};
// Each fixture has a fixed number of completed inputs. The number of frames
// and the response sizes can differ between hosts. Pending pulls don't count.
const fileIrCases = {
  standard: {done:{auto:3, liberty:5, netlist:4}, command:11, restore:1, startup:0,
    details:{pages:2, largeBytes:65 * 1024 ** 2, sharedFrames:1}},
  netlist: {done:{netlist:10}, command:6, restore:4, startup:0, details:{pages:2, restores:5}},
  attachment: {done:{"cell-config":5, netlist:5, timing:8, golden:1, auto:1}, command:8, restore:0, startup:12,
    details:{opens:4, closes:4, diagnostics:4}},
  aig: {done:{auto:5, aig:17, level:7}, command:17, restore:12, startup:0,
    details:{restores:13, closes:12, diagnostics:3}}
};
export const fileIrHosts = ["node", "python", "elf"];
export const fileIrScenarios = Object.keys(fileIrCases);
const fileIrKeys = fileIrHosts.flatMap(host => fileIrScenarios.map(name => host + "/" + name));
const exactFields = (value, keys) => !!value && exactSet(Object.keys(value), keys);

export function validateFileIr(result) {
  const data = result.fileIr;
  demand(exactFields(data, ["commit","executed","failed","missing","runs"]) && /^[0-9a-f]{40}$/.test(data.commit) &&
    data.executed === fileIrKeys.length && data.executed === result.passed && data.failed === 0 && data.missing === 0 &&
    Array.isArray(data.runs) && exactSet(data.runs.map(run => run?.adapter + "/" + run?.scenario), fileIrKeys),
    "Missing, duplicated or failed server file IR scenarios");
  data.runs.forEach(validateFileIrRun);
}

export function validateFileIrRun(run) {
  const sum = counts => Object.values(counts).reduce((a,b) => a+b, 0);
  const {adapter, scenario, ir, details} = run;
  const expected = fileIrCases[scenario];
  const label = "Invalid server file IR evidence for " + adapter + "/" + scenario;
  demand(exactFields(run, ["adapter","scenario","checks","ir","details"]) && fileIrHosts.includes(adapter) &&
    fileIrScenarios.includes(scenario) && run.checks === (scenario === "standard" ? 6 : 1) &&
    exactFields(details, Object.keys(expected.details)) &&
    // Node includes a stack on the extra FILE_CHANGED restore refusal.
    Object.entries(expected.details).every(([key,count]) => details[key] ===
      count + Number(scenario === "aig" && adapter === "node" && key === "diagnostics")), label);
  const kinds = Object.keys(expected.done);
  demand(exactFields(ir, ["rawRequests","uploads","leaked","unreadable","frames","completed","bytes","channels","cancelledFrames"]) &&
    (ir.cancelledFrames === 0 || (scenario === "standard" && ir.cancelledFrames === 1)) &&
    [ir.rawRequests,ir.uploads,ir.leaked,ir.unreadable].every(value => value === 0) &&
    exactFields(ir.frames, kinds) && exactFields(ir.completed, kinds) && kinds.every(kind =>
      ir.completed[kind] === expected.done[kind] + (kind === "liberty" ? ir.cancelledFrames : 0) &&
      Number.isSafeInteger(ir.frames[kind]) &&
      ir.frames[kind] >= ir.completed[kind] && ir.frames[kind] <= ir.completed[kind] * 8192) &&
    exactFields(ir.channels, ["input-ir","restore-ir","startup-ir"]) &&
    [expected.command + ir.cancelledFrames,expected.restore,expected.startup].every((minimum, index) => {
      const count = ir.channels[["input-ir","restore-ir","startup-ir"][index]];
      return Number.isSafeInteger(count) && (minimum ? count >= minimum : count === 0);
    }) && sum(ir.frames) === sum(ir.channels) && Number.isSafeInteger(ir.bytes) &&
    ir.bytes >= sum(ir.frames) && ir.bytes <= sum(ir.frames) * (256 * 1024 + 128), label);
}

// The last fully verified Linux baseline. Check the discovered files as well
// so additions to one file cannot compensate for a missing suite.
const standardChecks = { server_file_ir:fileIrKeys.length, unit: 3574, architecture: 1, mapped: 47, benchmark: 3, netlist_stages: 282 };
export const requiredChecks = mode => mode === "release" ? { ...dynamicChecks, ...standardChecks } : { ...dynamicChecks };

export const requiresDiagnostics = id => Object.hasOwn(dynamicChecks, id) || id === "server_file_ir";

export function releaseEnvironment(env) {
  const result = { ...env, NGB_YOSYS_BROWSER: "1", NGB_PROVIDER_ADAPTER: "node",
    NGB_EVENT_ADAPTERS: selectionHosts.join(","), NGB_PROTOCOL_ADAPTERS: "npm,elf,python", MAPPED_CASE_NO_COLLAPSE: "1",
    MAPPED_CASE_PROVIDER: DEFAULT_LAYOUT_PROVIDER_ID, PYTHONDONTWRITEBYTECODE: "1" };
  // Developer filters or custom budgets must never shrink a release run.
  for (const key of ["NGB_YOSYS_WORKFLOW_LANE", "NGB_QA_ONLY_CAPTION", "NGB_RELEASE_EVIDENCE",
    "MAPPED_CASE_ROOT", "EXPECTED_MAPPED_CASES", "MAPPED_CASE_TIMEOUT_MS", "MAX_CASE_VIOLATIONS", "NETLIST_STAGE_PROVIDER",
    "MAX_TOTAL_VIOLATIONS", "BENCHMARK_SIZES", "BENCHMARK_RUNS", "BENCHMARK_PROVIDER",
    "NGB_RUNTIME", "NGB_LAUNCHER_BIN", "NGB_NODE_BINARY", "NGB_SERVE_SCRIPT",
    "NODE_TEST_CONTEXT", "NODE_OPTIONS", "PYTHON", "PYTHONOPTIMIZE", "NGB_RELEASE_AUDIT",
    "NGB_ADAPTERS", "NGB_TEST_NETLIST_IR", "NGB_TEST_ATTACHMENT_IR", "NGB_TEST_AIG_IR", "NGB_TEST_GROUPS",
    "NGB_CHROME_BINARY", "NGB_RELEASE_COMMIT", "NGB_IR_TARGET", "NGB_FILE_IR_RUNTIME",
    "NGB_LOG_DIR", "NGB_LOG_MAX_BYTES"]) delete result[key];
  return result;
}

export function demand(value, message) {
  if (!value) throw Object.assign(new Error(message), { code: "release.incomplete" });
}

export function pythonCounts(output) {
  const match = /Ran (\d+) tests? in [\d.]+s\s+OK\s*$/.exec(output);
  demand(match, "Missing unittest success summary or a Python test was skipped");
  return { passed: Number(match[1]), skipped: [] };
}

function exactSet(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length && expected.every(item => actual.includes(item));
}

const large = value => Number.isSafeInteger(value) && value > 2000;
const clean = result => ["error", "failure", "signal", "failed", "cancelled", "todo"].every(key => !Object.hasOwn(result, key));

// Keep the same six observations in the Linux result and the portable receipt.
// Validate correlation and ordering again on the packaging host.
export function validateOnlineLarge(result) {
  // Reject terminal failures before browserEvidence projects the portable fields.
  demand(result && clean(result), "Failed or cancelled online observation");
  const { start, synthesis, clicks, path, switches, refresh, metrics, pageErrors } = result;
  // Only these nested fields travel in the portable report. Keep private
  // traces and raw diagnostics out of every observation, including timings.
  const fields = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value) &&
    exactSet(Object.keys(value), keys);
  const list = (values, length) => Array.isArray(values) && values.length === length &&
    Object.keys(values).length === length && !values.includes(undefined);
  const identifier = value => typeof value === "string" && value.trim().length > 0 && value.length <= 1024;
  const elapsed = value => Number.isFinite(value) && value > 0;
  const sampled = input => fields(input, ["panMs", "zoomMs", "endMs"]) && elapsed(input.endMs) &&
    [input.panMs, input.zoomMs].every(ms => ms === null || elapsed(ms) && ms < input.endMs);
  const both = input => sampled(input) && elapsed(input.panMs) && elapsed(input.zoomMs);
  const sequence = (values, expected) => list(values, expected.length) &&
    expected.every((value, i) => value === values[i]);
  const correlated = item => identifier(item.requestId) && item.receiptId === item.requestId;
  demand(sequence(pageErrors, []) && fields(start, ["connected", "displayed"]) &&
    start.connected === true && start.displayed === 1,
    "Missing online startup at rev 1 or unexpected page errors");
  demand(fields(synthesis, ["revisions", "passes", "moduleName", "available", "displayed",
      "rawCells", "wholeNodes", "searchFirst", "backend"]) &&
    sequence(synthesis.passes, ["hierarchy", "proc", "opt", "techmap", "abc_clean"]) &&
    sequence(synthesis.revisions, [2, 3, 4, 5, 6]) && synthesis.available === 6 && synthesis.displayed === 6 &&
    identifier(synthesis.moduleName) && /\bcore_pipe_large\b/.test(synthesis.moduleName) &&
    large(synthesis.rawCells) && large(synthesis.wholeNodes) && synthesis.searchFirst === true && synthesis.backend === "canvas",
    "Incomplete online synthesis or large Canvas render");
  demand(list(clicks, 3) && clicks.every(click =>
    fields(click, ["gate", "selected", "ownerSelected", "requestId", "receiptId", "revision", "side",
      "pageId", "cells", "tclMs", "ownerMs", "hoverQuiet"]) &&
    identifier(click.gate) && click.selected === click.gate && click.ownerSelected === synthesis.moduleName + "/" + click.gate &&
    click.revision === 6 && click.side === "single" &&
    click.pageId === "p1" && click.cells === 1 && click.hoverQuiet === true &&
    correlated(click) && elapsed(click.tclMs) && elapsed(click.ownerMs) && click.tclMs <= click.ownerMs) &&
    new Set(clicks.map(click => click.gate)).size === 3 && new Set(clicks.map(click => click.requestId)).size === 3,
    "Missing, stale or mismatched online selection receipts");
  demand(fields(path, ["revision", "gate", "root", "from", "to", "length"]) &&
    path.revision === 6 && path.gate === path.root && clicks.some(click => click.gate === path.gate) &&
    identifier(path.from) && identifier(path.to) && path.from !== path.to && [path.from, path.to].includes(path.gate) &&
    Number.isSafeInteger(path.length) && path.length > 0,
    "Missing Shell focus or path for a clicked gate");
  demand(list(switches, 2) && switches.every(turn =>
    fields(turn, ["revision", "views", "root", "requestId", "receiptId", "clockBeforeCommit", "overlap"]) &&
    turn.revision === 6 && turn.root === path.root && sequence(turn.views, ["focused", "bits", "buses", "whole"]) && correlated(turn) &&
    turn.clockBeforeCommit === true && sampled(turn.overlap)) &&
    switches[0].requestId !== switches[1].requestId && switches.some(turn => both(turn.overlap)),
    "Incomplete online view switches, request correlation or input overlap");
  const { pass, compare } = refresh ?? {};
  demand(fields(refresh, ["before", "available", "displayed", "pass", "selectionCleared", "overlap",
      "refreshInput", "notificationMs", "compare", "cleaned"]) &&
    fields(pass, ["sourcePass", "requestId", "receiptId"]) && pass.sourcePass === "opt" && correlated(pass) &&
    refresh.before === 6 && refresh.available === 7 && refresh.displayed === 7 && refresh.selectionCleared === true &&
    both(refresh.overlap) && elapsed(refresh.notificationMs) && refresh.notificationMs + 1 >= refresh.overlap.endMs &&
    sampled(refresh.refreshInput) && (elapsed(refresh.refreshInput.panMs) || elapsed(refresh.refreshInput.zoomMs)),
    "Missing online opt receipt, refresh or interaction overlap");
  demand(fields(compare, ["moduleName", "sideA", "sideB", "single", "staleRejected", "rejectedGate"]) &&
    compare.moduleName === synthesis.moduleName && compare.rejectedGate === path.gate &&
    compare.sideA === 6 && compare.sideB === 7 && compare.single === 7 && compare.staleRejected === true && refresh.cleaned === true,
    "Incomplete online Compare or cleanup");
  const shellTimings = ["wholeTicketMs", "passTicketMs", "localClockMs"];
  demand(fields(metrics, ["shellMs", "selectionMs", "viewMs", "frameGapMs", ...shellTimings]) &&
    Object.values(metrics).every(elapsed) && shellTimings.every(key => metrics[key] <= metrics.shellMs) &&
    switches.every(turn => turn.overlap.endMs <= metrics.viewMs) && refresh.refreshInput.endMs <= metrics.viewMs &&
    metrics.selectionMs === Math.max(...clicks.map(click => click.ownerMs)), "Incomplete or inconsistent online timing metrics");
}

export function validateCheck(id, result, minimum) {
  demand(result?.status === "passed" && clean(result) && Number.isSafeInteger(result.durationMs) && result.durationMs >= 0 &&
    Number.isSafeInteger(result.passed) && result.passed >= minimum,
    `${id} did not pass at least ${minimum} required checks`);
  const allowed = "Darwin verifies a live Unix listener with the installed Apple lsof";
  demand(Array.isArray(result.skipped) && (!result.skipped.length ||
    (id === "unit" && result.skipped.length === 1 && result.skipped[0] === allowed)), `${id} skipped required tests`);
  if (requiresDiagnostics(id)) {
    const mismatch = diagnosticMismatch(id, result.diagnostics);
    demand(!mismatch, id + " diagnostics: " + mismatch);
  }
  if (id === "server_file_ir") validateFileIr(result);
  if (id === "yosys_workflow_regressions") {
    demand(exactSet(Object.keys(result.lanes ?? {}), Object.keys(workflowLanes)), "Missing or unexpected workflows");
    for (const [lane, steps] of Object.entries(workflowLanes)) {
      demand(exactSet(result.lanes[lane], steps), `Missing or duplicated workflow steps for ${lane}`);
    }
  }
  if (id === "yosys_qa_scenario") {
    demand(large(result.canvasNodes) && large(result.exportedNodes) && exactSet(result.lod, ["overview", "middle", "full"]) &&
      exactSet(result.focusedModes, ["bits", "bus"]) && result.reconvergence === true && result.oneToMany === true,
      "Missing QA graph, opt-to-abc mapping, Canvas or SVG evidence");
  }
  if (id === "yosys_adapter") demand(result.gui === true && result.identity === true, "Missing Yosys GUI, identity or Tcl round trip");
  if (id === "yosys_qa_helpers_large") demand(large(result.verifiedNodes), "Missing measured Tcl Canvas check");
  if (id === "yosys_qa_online_large") validateOnlineLarge(result);
  if (id === "yosys_qa_read_selection") demand(result.recovered === true, "Missing read selection failure and recovery");
  if (id === "yosys_qa_history_pages") demand(result.pages === true, "Missing history or second page");
  if (id === "live_provider") demand(result.staleTiming === true, "Missing stale timing verification");
  if (id === "selection_browser") demand(exactSet(result.hosts, selectionHosts), "Missing browser selection host");
  if (id === "unit") demand(Number.isSafeInteger(result.testFiles) && result.testFiles >= 465 &&
    result.testFiles <= result.passed, "Missing unit test files");
  if (id === "mapped") demand(result.hardInvariants === true, "Missing strict mapped invariants");
  if (id === "mapped" || id === "benchmark") demand(result.provider === DEFAULT_LAYOUT_PROVIDER_ID && result.fullNode === true,
    `${id} must use the default provider and full graphs`);
  if (id === "netlist_stages") {
    demand(result.passed === 282 && result.designs === 47 && result.stageInputs === 141 && result.profiles === 282 &&
      result.timeoutMs === 45000 && result.provider === DEFAULT_LAYOUT_PROVIDER_ID &&
      ["completeFixtureSet", "fullGate", "fullNode", "hardInvariants", "strictRouting", "fallbackForbidden"].every(key => result[key] === true),
      "Missing complete 47-design, three-stage Bus/Bits strict matrix");
    const names = result.caseNames;
    demand(Array.isArray(names) && names.length === 47 && new Set(names).size === 47 &&
      names.every(name => typeof name === "string" && /^[a-zA-Z0-9_]+$/.test(name)) &&
      JSON.stringify(names) === JSON.stringify([...names].sort()), "Missing unique stage fixture identities");
    demand(typeof result.manifestSha256 === "string" && /^[a-f0-9]{64}$/.test(result.manifestSha256) &&
      result.profileSha256 === expectedStageProfileSha256(names), "Missing stage manifest or complete profile identity");
    for (const [field, keys, profiles] of [["byStage", NETLIST_STAGES, 94], ["byMode", NETLIST_STAGE_MODES, 141]]) {
      demand(exactSet(Object.keys(result[field] ?? {}), keys) && keys.every(key =>
        result[field][key]?.profiles === profiles && result[field][key]?.failed === 0), "Incomplete stage or mode coverage");
    }
  }
}

export function verifyReceipt(receipt, commit, version) {
  demand(receipt?.schema === 4 && receipt.mode === "release" && receipt.status === "passed" && clean(receipt) &&
    receipt.platform === "linux", "A completed Linux test:release report is required");
  const timestamp = value => typeof value === "string" && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
  demand(timestamp(receipt.started) && timestamp(receipt.finished) && receipt.started < receipt.finished,
    "Missing or invalid release interval");
  demand(["node", "yosys", "python", "chrome"].every(key => typeof receipt.tools?.[key] === "string" &&
    receipt.tools[key].trim().length > 0), "Missing tool versions");
  demand(/^[0-9a-f]{40}$/.test(commit) && receipt.commit === commit && receipt.version === version,
    "Release report does not match the current commit and version");
  demand(receipt.tools.fileIr === "ngb-file-ir/2", "Missing or incompatible file IR runtime");
  const required = requiredChecks("release");
  demand(exactSet(Object.keys(receipt.checks ?? {}), Object.keys(required)), "Missing or unexpected release checks");
  for (const [id, minimum] of Object.entries(required)) validateCheck(id, receipt.checks[id], minimum);
  demand(receipt.checks.server_file_ir.fileIr.commit === commit, "Server file IR evidence belongs to another commit");
  demand(exactSet(receipt.checks.netlist_stages.caseNames, readStageFixtureNamesSync()), "Stage receipt differs from the checkout's actual fixture IDs");
  const input = receipt.inputs?.netlistStages;
  demand(input && ["manifestPath", "originalManifestPath"].every(key => typeof input[key] === "string" && input[key].trim().length > 0) &&
    typeof input.sha256 === "string" && /^[a-f0-9]{64}$/.test(input.sha256) &&
    input.sha256 === receipt.checks.netlist_stages.manifestSha256, "Stage receipt does not match the preflight manifest identity");
  return commit;
}
