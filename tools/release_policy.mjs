import { DEFAULT_LAYOUT_PROVIDER_ID } from "../src/layout/providerDefaults.js";

// Each entry is mandatory. The same catalogue validates the portable receipt
// on the packaging machine, where the Linux evidence directories aren't present.
export const workflowLanes = { regressions: 4, timing: 4, "analysis-compare": 1, navigation: 6, search: 1 };
export const pythonSuites = {
  test_dto_aliases: 4, test_identity_selection: 12, test_trace_projection: 15,
  test_snapshot_extension: 7, yosys_qa_helpers_e2e: 8
};
export const browserSuites = {
  yosys_adapter: 2, yosys_qa_scenario: 2, yosys_workflow_regressions: Object.keys(workflowLanes).length,
  yosys_qa_helpers_large: 1, yosys_qa_history_pages: 1, yosys_qa_read_selection: 1
};
const dynamicChecks = {
  ...pythonSuites, ...browserSuites, live_provider: 9, native_events: 1, selection_events: 3, remote_protocol: 60
};
const standardChecks = { unit: 1, architecture: 1, mapped: 47, benchmark: 3 };
export const requiredChecks = mode => mode === "release" ? { ...dynamicChecks, ...standardChecks } : { ...dynamicChecks };

export function releaseEnvironment(env) {
  const result = { ...env, NGB_YOSYS_BROWSER: "1", NGB_PROVIDER_ADAPTER: "node",
    NGB_PROTOCOL_ADAPTERS: "npm,elf,python", MAPPED_CASE_NO_COLLAPSE: "1",
    MAPPED_CASE_PROVIDER: DEFAULT_LAYOUT_PROVIDER_ID, PYTHONDONTWRITEBYTECODE: "1" };
  // Developer filters or custom budgets must never shrink a release run.
  for (const key of ["NGB_YOSYS_WORKFLOW_LANE", "NGB_QA_ONLY_CAPTION", "NGB_RELEASE_EVIDENCE",
    "MAPPED_CASE_ROOT", "EXPECTED_MAPPED_CASES", "MAPPED_CASE_TIMEOUT_MS", "MAX_CASE_VIOLATIONS",
    "MAX_TOTAL_VIOLATIONS", "BENCHMARK_SIZES", "BENCHMARK_RUNS", "BENCHMARK_PROVIDER",
    "NODE_TEST_CONTEXT", "NODE_OPTIONS"]) delete result[key];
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

export function validateCheck(id, result, minimum) {
  demand(result?.status === "passed" && Number.isSafeInteger(result.passed) && result.passed >= minimum,
    `${id} did not pass at least ${minimum} required checks`);
  const allowed = "Darwin verifies a live Unix listener with the installed Apple lsof";
  demand(Array.isArray(result.skipped) && (!result.skipped.length ||
    (id === "unit" && result.skipped.length === 1 && result.skipped[0] === allowed)), `${id} skipped required tests`);
  if (id === "yosys_workflow_regressions") {
    for (const [lane, steps] of Object.entries(workflowLanes)) {
      demand(Number.isSafeInteger(result.lanes?.[lane]) && result.lanes[lane] >= steps, `Missing workflow evidence for ${lane}`);
    }
  }
  if (id === "yosys_qa_scenario") {
    demand(result.canvasNodes > 2000 && result.lod === 3 && result.exportedNodes > 2000, "Missing large Canvas or SVG evidence");
  }
  if (id === "yosys_adapter") demand(result.gui === true, "Missing Yosys GUI and Tcl round trip");
  if (id === "yosys_qa_history_pages") demand(result.pages === true, "Missing history or second page");
  if (id === "live_provider") demand(result.staleTiming === true, "Missing stale timing verification");
  if (id === "mapped") demand(result.hardInvariants === true, "Missing strict mapped invariants");
  if (id === "mapped" || id === "benchmark") demand(result.provider === DEFAULT_LAYOUT_PROVIDER_ID && result.fullNode === true,
    `${id} must use the default provider and full graphs`);
}

export function verifyReceipt(receipt, commit, version) {
  demand(receipt?.schema === 1 && receipt.mode === "release" && receipt.status === "passed" &&
    receipt.platform === "linux", "A completed Linux test:release report is required");
  demand(/^[0-9a-f]{40}$/.test(commit) && receipt.commit === commit && receipt.version === version,
    "Release report does not match the current commit and version");
  for (const [id, minimum] of Object.entries(requiredChecks("release"))) validateCheck(id, receipt.checks?.[id], minimum);
  return commit;
}
