import assert from "node:assert/strict";
import test from "node:test";
import {
  checkBackgroundGestures, checkCompareLatency, checkHierarchyAudit, checkHierarchyLatency,
  checkInteractionFrames, hierarchyBudgets, hierarchySummary, requireHierarchyLatency
} from "../../tools/large_hierarchy_acceptance.mjs";

function timings() {
  const values = Object.fromEntries(Object.keys(hierarchyBudgets).map(key => [key, [1]]));
  for (const key of ["directory", "selectInstance", "inspect"]) values[key] = Array(9).fill(1);
  values.inspectTcl = Array(10).fill(1);
  values.submit = [1, 2, 3, 4, 5];
  values.openDefinition = [1, 2];
  values.inspectDefinition = [1, 2];
  values.reportImport = [1, 2, 3];
  return values;
}

function frames() {
  return { gaps: Array(100).fill(16), longTasks: [], pans: 8, zooms: 4, elapsedMs: 3000 };
}

test("every million-cell action is required, including cold work and isolated tail outliers", () => {
  const samples = timings();
  assert.deepEqual(checkHierarchyLatency(samples).violations, []);
  for (const action of Object.keys(samples)) {
    for (const values of [undefined, [], [NaN], [Infinity], [0], [-1], [1, , 2]]) {
      const result = checkHierarchyLatency({ ...samples, [action]: values });
      assert.deepEqual(result.violations, [{ action, reason: "missing-or-invalid" }]);
    }
    const report = { samples: { ...samples, [action]: [...Array(30).fill(1), hierarchyBudgets[action]] } };
    assert.throws(() => requireHierarchyLatency(report), { code: "large-shell.latency-failed" });
    assert.equal(report.latency.limits[action].p95Ms, 1);
    assert.equal(report.latency.violations[0].reason, "deadline");
  }
  for (const key of ["inspectTcl", "openDefinition", "inspectDefinition", "reportImport"])
    assert.equal(checkHierarchyLatency({ ...samples, [key]: samples[key].slice(1) }).violations[0].action, key);
});

test("view transitions and continuous gestures enforce separate stall and blocking budgets", () => {
  const data = frames();
  assert.equal(checkInteractionFrames(data).maxMs, 16);
  assert.equal(checkBackgroundGestures(data).p95Ms, 16);
  for (const patch of [{ elapsedMs: 2999 }, { zooms: 0 }, { pans: 0 }, { gaps: Array(100).fill(20) },
    { longTasks: [75, 75] }]) assert.throws(() => checkBackgroundGestures({ ...data, ...patch }));
  assert.throws(() => checkInteractionFrames({ ...data, longTasks: [90, 90] }));
  for (const patch of [{ gaps: [] }, { gaps: [200, ...data.gaps] }, { gaps: Array(100).fill(50) },
    { gaps: Array(30) }, { longTasks: [NaN] }]) {
    assert.throws(() => checkInteractionFrames({ ...data, ...patch }));
    assert.throws(() => checkBackgroundGestures({ ...data, ...patch }));
  }
});

test("hierarchy audit requires setup and cleanup, exactly one busy warning and zero unrelated errors", () => {
  const events = {
    "console/hierarchy/info/attached": 1, "console/hierarchy/info/closed": 1, "process/hierarchy/info/log.ready": 1,
    "backend/large-shell/info/attached": 1, "backend/large-shell/info/closed": 1,
    "backend/launcher/info/terminal": 1, "backend/runner/info/checked": 1,
    "process/hierarchy/warning/netlist.connections-partial": 8, "process/hierarchy/warning/provider.busy": 1,
    "process/hierarchy/warning/timing.partial-match": 1
  };
  checkHierarchyAudit("hierarchy", events);
  for (const key of Object.keys(events)) {
    const missing = { ...events };
    delete missing[key];
    assert.throws(() => checkHierarchyAudit("hierarchy", missing));
    assert.throws(() => checkHierarchyAudit("hierarchy", { ...events, [key]: events[key] + 1 }));
  }
  assert.throws(() => checkHierarchyAudit("hierarchy", { ...events, "backend/launcher/error/unclassified": 1 }));
  assert.throws(() => checkHierarchyAudit("instance-timing-compare", events));
});

test("the same definition must have distinct occurrences, signed slack and a consistent return visit", () => {
  const pair = path => ({ left: { moduleName: "lane", occurrencePath: [...path, "x"] },
    right: { moduleName: "lane", occurrencePath: [...path, "y"] } });
  const targets = { ...pair([]), deep: pair(["bank"]), standardCells: 1_000_000 };
  const visits = [targets, targets.deep].flatMap(({ left, right }) => [
    { ...left, slack: -0.5 }, { ...right, slack: 1 }, { ...left, slack: -0.5 }
  ]);
  const report = { name: "hierarchy", baseline: false, peakHeapMiB: 20, controls: [], samples: timings(),
    definition: { moduleName: "lane", occurrencePath: [], slack: -0.125 },
    reopened: { moduleName: "lane", occurrencePath: [], slack: -0.625 },
    importedVisits: [{ ...targets.deep.left, slack: -0.125 }, { ...targets.deep.left, slack: -0.5 }, { ...targets.deep.right, slack: 0.75 }],
    interaction: frames(), gestures: frames(), backgroundIndex: { status: "completed" }, targets, visits };
  assert.equal(hierarchySummary(report).selectInstance.count, 9);
  for (const patch of [{ controls: [{ event: "job.failed" }] }, { backgroundIndex: { status: "cancelled" } },
    { baseline: true }, { peakHeapMiB: 300 }, { definition: { ...report.definition, occurrencePath: ["bank"] } },
    { targets: { ...targets, right: targets.left } }, { reopened: report.definition },
    { importedVisits: report.importedVisits.slice(1) }, { importedVisits: [...report.importedVisits].reverse() },
    { targets: { ...targets, standardCells: 999_999 } }, { visits: visits.slice(1) }])
    assert.throws(() => hierarchySummary({ ...report, ...patch }));
  visits[5].slack = -0.01;
  assert.throws(() => hierarchySummary(report));
});

test("Compare checks the exact actions on each side and timing identity after a manual swap", () => {
  const once = ["start-tcl", "launch-yosys-and-ngb", "start-to-ready", "hierarchy", "proc", "opt", "techmap", "abc_clean",
    "pair-and-open", "join-to-ready", "read-paired-module", "verify-live-hierarchy", "enter-compare", "import-external-report"];
  const twice = ["choose-A", "choose-B", "apply-parents", "enter-bank_east", "enter-bank_west", "check-scope-A",
    "check-scope-B", "fit-both", ...["A", "B"].flatMap(side =>
      ["inspect-pin-", "inspect-port-", "select-cell-", "timing-tab-"].map(prefix => prefix + side))];
  const steps = [...once, ...twice, ...twice].map(action => ({ action, completed: true, ms: 1 }));
  const east = { rootModuleName: "bank_east", slackNs: -0.375 }, west = { rootModuleName: "bank_west", slackNs: 0.125 };
  const rounds = [[east, west], [west, east]].map(([a, b]) => ({ sides: [{ ...a, side: "A" }, { ...b, side: "B" }] }));
  const report = { name: "instance-timing-compare", baseline: false, peakHeapMiB: 20, controls: [],
    interaction: frames(), census: { expandedCells: 1_048_580 }, steps, rounds };
  assert.equal(hierarchySummary(report)["timing-tab-A"].count, 2);
  for (const patch of [{ action: "timing-tab-A" }, { completed: false }, { ms: 500, limitMs: 5000 }, { ms: NaN }])
    assert.throws(() => checkCompareLatency([...steps.slice(0, -1), { ...steps.at(-1), ...patch }]));
  rounds[1].sides[0].slackNs = east.slackNs;
  assert.throws(() => hierarchySummary(report));
});
