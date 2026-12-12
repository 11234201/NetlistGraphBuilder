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
  test_dto_aliases: 4, test_identity_selection: 12, test_trace_projection: 15,
  test_snapshot_extension: 10, yosys_qa_helpers_e2e: 9
};
export const browserSuites = {
  yosys_adapter: 2, yosys_qa_scenario: 2, yosys_workflow_regressions: Object.keys(workflowLanes).length,
  yosys_qa_helpers_large: 1, yosys_qa_history_pages: 1, yosys_qa_read_selection: 1, yosys_qa_online_large: 1
};
const dynamicChecks = {
  ...pythonSuites, ...browserSuites, live_provider: 9, native_events: 1, selection_events: 3,
  selection_events_tcl_e2e: 4, selection_browser: 3, remote_protocol: 60
};
// The last fully verified Linux baseline. Check the discovered files as well
// so additions to one file cannot compensate for a missing suite.
const standardChecks = { unit: 3574, architecture: 1, mapped: 47, benchmark: 3, netlist_stages: 282 };
export const requiredChecks = mode => mode === "release" ? { ...dynamicChecks, ...standardChecks } : { ...dynamicChecks };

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
export function validateOnlineLarge({ start, synthesis, clicks, path, switches, refresh, metrics, pageErrors }) {
  const identifier = value => typeof value === "string" && value.trim().length > 0 && value.length <= 1024;
  const elapsed = value => Number.isFinite(value) && value > 0;
  const sampled = input => elapsed(input?.endMs) && [input.panMs, input.zoomMs].every(ms =>
    ms === null || elapsed(ms) && ms < input.endMs);
  const both = input => sampled(input) && elapsed(input.panMs) && elapsed(input.zoomMs);
  const sequence = (values, expected) => Array.isArray(values) && values.length === expected.length &&
    expected.every((value, i) => value === values[i]);
  const correlated = item => identifier(item.requestId) && item.receiptId === item.requestId;
  demand(sequence(pageErrors, []) && start?.connected === true && start.displayed === 1,
    "Missing online startup at rev 1 or unexpected page errors");
  demand(sequence(synthesis?.revisions, [2, 3, 4, 5, 6]) && synthesis.available === 6 && synthesis.displayed === 6 &&
    large(synthesis.rawCells) && large(synthesis.wholeNodes) && synthesis.searchFirst === true && synthesis.backend === "canvas",
    "Incomplete online synthesis or large Canvas render");
  demand(Array.isArray(clicks) && clicks.length === 3 && clicks.every(click =>
    identifier(click?.gate) && click.selected === click.gate && click.revision === 6 && click.side === "single" &&
    click.pageId === "p1" && click.cells === 1 && click.hoverQuiet === true &&
    correlated(click) && elapsed(click.tclMs) && elapsed(click.ownerMs) && click.tclMs <= click.ownerMs) &&
    new Set(clicks.map(click => click.gate)).size === 3 && new Set(clicks.map(click => click.requestId)).size === 3,
    "Missing, stale or mismatched online selection receipts");
  demand(path?.revision === 6 && path.gate === path.root && clicks.some(click => click.gate === path.gate) &&
    identifier(path.from) && identifier(path.to) && path.from !== path.to && [path.from, path.to].includes(path.gate) &&
    Number.isSafeInteger(path.length) && path.length > 0,
    "Missing Shell focus or path for a clicked gate");
  demand(Array.isArray(switches) && switches.length === 2 && switches.every(turn => turn?.revision === 6 &&
    turn.root === path.root && sequence(turn.views, ["focused", "bits", "buses", "whole"]) && correlated(turn) &&
    turn.clockBeforeCommit === true && sampled(turn.overlap)) &&
    switches[0].requestId !== switches[1].requestId && switches.some(turn => both(turn.overlap)),
    "Incomplete online view switches, request correlation or input overlap");
  const compare = refresh?.compare;
  demand(refresh?.before === 6 && refresh.available === 7 && refresh.displayed === 7 && both(refresh.overlap) &&
    sampled(refresh.refreshInput) && (elapsed(refresh.refreshInput.panMs) || elapsed(refresh.refreshInput.zoomMs)) &&
    elapsed(refresh.notificationMs) && identifier(compare?.moduleName) && /\bcore_pipe_large\b/.test(compare.moduleName) &&
    compare.sideA === 6 && compare.sideB === 7 && compare.single === 7 && compare.staleRejected === true && refresh.cleaned === true,
    "Incomplete online optimization overlap, refresh, Compare or cleanup");
  demand(["shellMs", "selectionMs", "viewMs", "frameGapMs"].every(key => elapsed(metrics?.[key])) &&
    metrics.selectionMs === Math.max(...clicks.map(click => click.ownerMs)), "Incomplete or inconsistent online timing metrics");
}

export function validateCheck(id, result, minimum) {
  demand(result?.status === "passed" && clean(result) && Number.isSafeInteger(result.durationMs) && result.durationMs >= 0 &&
    Number.isSafeInteger(result.passed) && result.passed >= minimum,
    `${id} did not pass at least ${minimum} required checks`);
  const allowed = "Darwin verifies a live Unix listener with the installed Apple lsof";
  demand(Array.isArray(result.skipped) && (!result.skipped.length ||
    (id === "unit" && result.skipped.length === 1 && result.skipped[0] === allowed)), `${id} skipped required tests`);
  if (Object.hasOwn(dynamicChecks, id)) {
    const mismatch = diagnosticMismatch(id, result.diagnostics);
    demand(!mismatch, id + " diagnostics: " + mismatch);
  }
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
  demand(receipt?.schema === 3 && receipt.mode === "release" && receipt.status === "passed" && clean(receipt) &&
    receipt.platform === "linux", "A completed Linux test:release report is required");
  const timestamp = value => typeof value === "string" && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
  demand(timestamp(receipt.started) && timestamp(receipt.finished) && receipt.started < receipt.finished,
    "Missing or invalid release interval");
  demand(["node", "yosys", "python", "chrome"].every(key => typeof receipt.tools?.[key] === "string" &&
    receipt.tools[key].trim().length > 0), "Missing tool versions");
  demand(/^[0-9a-f]{40}$/.test(commit) && receipt.commit === commit && receipt.version === version,
    "Release report does not match the current commit and version");
  const required = requiredChecks("release");
  demand(exactSet(Object.keys(receipt.checks ?? {}), Object.keys(required)), "Missing or unexpected release checks");
  for (const [id, minimum] of Object.entries(required)) validateCheck(id, receipt.checks[id], minimum);
  demand(exactSet(receipt.checks.netlist_stages.caseNames, readStageFixtureNamesSync()), "Stage receipt differs from the checkout's actual fixture IDs");
  const input = receipt.inputs?.netlistStages;
  demand(input && ["manifestPath", "originalManifestPath"].every(key => typeof input[key] === "string" && input[key].trim().length > 0) &&
    typeof input.sha256 === "string" && /^[a-f0-9]{64}$/.test(input.sha256) &&
    input.sha256 === receipt.checks.netlist_stages.manifestSha256, "Stage receipt does not match the preflight manifest identity");
  return commit;
}
