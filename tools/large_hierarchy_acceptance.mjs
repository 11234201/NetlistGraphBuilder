import assert from "node:assert/strict";

// Budgets for the indexed bp_quad exercise. Each action is checked separately.
// Keep all raw samples, including cold outliers. A deadline is not a timeout.
export const hierarchyBudgets = Object.freeze({
  shellStart: 1000, launch: 5000, page: 5000, startToPaint: 5000, pairToPaint: 1000, directory: 500,
  expand: 500, selectModule: 1000, openDefinition: 1000, inspectDefinition: 1000,
  selectInstance: 1000, inspect: 500, inspectTcl: 1000,
  timingRefresh: 500, timingFailure: 1000, timingRecovery: 1000, reportImport: 1000,
  localClock: 100, backgroundIndex: 60000, submit: 30, focus: 400
});

export const compareBudgets = Object.freeze({
  "start-tcl": 1000, "launch-yosys-and-ngb": 5000, "start-to-ready": 5000,
  hierarchy: 2000, proc: 2000, opt: 2000, techmap: 2000, abc_clean: 2000,
  "pair-and-open": 5000, "join-to-ready": 1000, "read-paired-module": 1000, "verify-live-hierarchy": 5000,
  "enter-compare": 2000, "import-external-report": 1000,
  "choose-A": 500, "choose-B": 500, "apply-parents": 1000, "enter-bank_east": 1000, "enter-bank_west": 1000,
  "check-scope-A": 1000, "check-scope-B": 1000, "fit-both": 500,
  "inspect-pin-A": 1000, "inspect-port-A": 1000, "select-cell-A": 500, "timing-tab-A": 500,
  "inspect-pin-B": 1000, "inspect-port-B": 1000, "select-cell-B": 500, "timing-tab-B": 500
});

export function checkCompareLatency(steps) {
  const times = {};
  for (const { action, ms, completed } of steps) {
    const deadlineMs = compareBudgets[action];
    assert.ok(completed === true && Number.isFinite(ms) && ms > 0 && ms < deadlineMs,
      "Missing or overdue Compare action " + action + " (" + ms + " ms, budget " + deadlineMs + " ms)");
    const item = times[action] ??= { count: 0, maxMs: 0, deadlineMs };
    item.count++;
    item.maxMs = Math.max(ms, item.maxMs);
  }
  for (const action of Object.keys(compareBudgets)) {
    const repeated = /^(choose-|apply-|enter-bank_|check-scope-|fit-|inspect-|select-|timing-tab-)/.test(action);
    assert.equal(times[action]?.count, repeated ? 2 : 1, "Missing or duplicate " + action);
  }
  return times;
}

export function checkHierarchyLatency(samples) {
  const limits = {}, violations = [];
  for (const [action, deadlineMs] of Object.entries(hierarchyBudgets)) {
    const values = samples?.[action];
    const minimum = { submit: 5, directory: 9, selectInstance: 9, inspect: 9, inspectTcl: 10,
      openDefinition: 2, inspectDefinition: 2, reportImport: 3 }[action] ?? 1;
    if (!Array.isArray(values) || values.length < minimum || [...values].some(ms => !Number.isFinite(ms) || ms <= 0)) {
      violations.push({ action, reason: "missing-or-invalid" });
      continue;
    }
    const ordered = [...values].sort((a, b) => a - b);
    const p95Ms = ordered[Math.ceil(ordered.length * .95) - 1], maxMs = ordered.at(-1);
    limits[action] = { count: values.length, p95Ms, maxMs, deadlineMs };
    if (maxMs >= deadlineMs) violations.push({ action, reason: "deadline", maxMs, deadlineMs });
  }
  return { limits, violations };
}

export function requireHierarchyLatency(report) {
  report.latency = checkHierarchyLatency(report.samples);
  if (report.latency.violations.length) {
    const actions = report.latency.violations.map(item => item.action).join(", ");
    throw Object.assign(new Error("Missing measurements or latency limit reached for " + actions),
      { code: "large-shell.latency-failed" });
  }
}

export function checkHierarchyAudit(name, observations) {
  const expected = {
    ["console/" + name + "/info/attached"]: 1, ["console/" + name + "/info/closed"]: 1,
    ["process/" + name + "/info/log.ready"]: 1,
    "backend/large-shell/info/attached": 1, "backend/large-shell/info/closed": 1,
    "backend/launcher/info/terminal": 1, "backend/runner/info/checked": 1
  };
  if (name === "opensta") {
    expected["process/opensta/warning/netlist.connections-partial"] = 8;
    expected["process/opensta/warning/timing.partial-match"] = 3;
  } else if (name === "hierarchy") {
    expected["process/hierarchy/warning/netlist.connections-partial"] = 8;
    expected["process/hierarchy/warning/timing.partial-match"] = 1;
    expected["process/hierarchy/warning/provider.busy"] = 1;
  } else {
    assert.equal(name, "instance-timing-compare");
    expected["process/instance-timing-compare/warning/timing.partial-match"] = 2;
  }
  assert.deepEqual(observations, expected, "Unexpected or missing browser, launcher or Process Log events");
}

function frameMetrics({ gaps, longTasks }) {
  assert.ok(Array.isArray(gaps) && gaps.length >= 30 && [...gaps].every(ms => Number.isFinite(ms) && ms > 0),
    "Missing interactive frame observations");
  assert.ok(Array.isArray(longTasks) && [...longTasks].every(ms => Number.isFinite(ms) && ms >= 0));
  const sorted = [...gaps].sort((a, b) => a - b);
  const p95Ms = sorted[Math.ceil(sorted.length * .95) - 1], maxMs = sorted.at(-1);
  const blockingMs = longTasks.reduce((sum, ms) => sum + Math.max(0, ms - 50), 0);
  const blockingFraction = blockingMs / gaps.reduce((total, ms) => total + ms, 0);
  return { p95Ms, maxMs, blockingMs, blockingFraction, count: sorted.length };
}

// Discrete navigation includes full view commits and worker startup. Its
// duration varies with the number of views. Bound stalls and busy fraction
// independently of the per-command deadlines and the sustained gesture gate.
export function checkInteractionFrames(interaction) {
  const metrics = frameMetrics(interaction);
  assert.ok(metrics.p95Ms < 50 && metrics.maxMs < 200 && metrics.blockingFraction < .05,
    "View transition stalled " + JSON.stringify(metrics));
  return metrics;
}

export function checkBackgroundGestures(gestures) {
  const metrics = frameMetrics(gestures);
  assert.ok(gestures.pans > 0 && gestures.zooms > 0 && gestures.elapsedMs >= 3000);
  assert.ok(metrics.p95Ms < 20 && metrics.maxMs < 200 && metrics.blockingMs < 50,
    "Background gesture budget exceeded " + JSON.stringify(metrics));
  return metrics;
}

export function hierarchySummary(report) {
  assert.equal(report.baseline, false);
  assert.ok(report.peakHeapMiB > 0 && report.peakHeapMiB < 300);
  assert.ok(report.controls.every(event => event.event !== "job.failed"));
  const frames = checkInteractionFrames(report.interaction);
  if (report.name === "hierarchy") {
    assert.ok(report.targets.standardCells >= 1_000_000);
    assert.equal(report.backgroundIndex.status, "completed");
    assert.equal(report.definition.moduleName, report.targets.deep.left.moduleName);
    assert.deepEqual(report.definition.occurrencePath, []);
    assert.equal(report.definition.slack, -0.125);
    assert.equal(report.reopened.moduleName, report.definition.moduleName);
    assert.deepEqual(report.reopened.occurrencePath, []);
    assert.equal(report.reopened.slack, -0.625);
    const { left, right } = report.targets.deep;
    assert.deepEqual(report.importedVisits.map(({ moduleName, occurrencePath, slack }) => [moduleName, occurrencePath, slack]), [
      [left.moduleName, left.occurrencePath, -0.125],
      [left.moduleName, left.occurrencePath, -0.5],
      [right.moduleName, right.occurrencePath, 0.75]
    ]);
    assert.equal(report.visits.length, 6);
    for (const [offset, pair] of [[0, report.targets], [3, report.targets.deep]]) {
      const visits = report.visits.slice(offset, offset + 3);
      assert.equal(pair.left.moduleName, pair.right.moduleName);
      assert.notDeepEqual(pair.left.occurrencePath, pair.right.occurrencePath);
      assert.deepEqual(visits.map(v => v.occurrencePath),
        [pair.left.occurrencePath, pair.right.occurrencePath, pair.left.occurrencePath]);
      assert.deepEqual(visits.map(v => Math.sign(v.slack)), [-1, 1, -1]);
      assert.equal(visits[0].slack, visits[2].slack);
    }
    requireHierarchyLatency(report);
    return { ...report.latency.limits, frames, gestures: checkBackgroundGestures(report.gestures) };
  }
  assert.equal(report.name, "instance-timing-compare");
  assert.equal(report.census.expandedCells, 1_048_580);
  assert.deepEqual(report.rounds.map(pair => pair.sides.map(s => [s.side, s.rootModuleName, s.slackNs])), [
    [["A", "bank_east", -0.375], ["B", "bank_west", 0.125]],
    [["A", "bank_west", 0.125], ["B", "bank_east", -0.375]]
  ]);
  return { ...checkCompareLatency(report.steps), frames };
}
