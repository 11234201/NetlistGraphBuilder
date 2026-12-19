import assert from "node:assert/strict";
import { checkBackgroundGestures, checkInteractionFrames } from "./large_hierarchy_acceptance.mjs";

// Independent max-mode OpenSTA report_arrival/report_required/report_slack
// for the registered bp_quad, typical Nangate45 and the original bsg_chip.sdc.
// These values are test oracles. They never enter a product request or overlay.
export const referenceHash = "c45b9b165983f4fefb511a643c255d59d4f7fb0b229f65e896d9cbd998f6777b";
const clocks = {
  btc_bp: [0.082663588, 2.111470699, 2.028806925],
  btc_host: [0.082663588, 2.278887510, 2.196223974],
  A_to_B: [1.115305424, 1.727394700, 0.612089276],
  B_to_A: [0.124149680, 1.727405548, 1.603255868]
};

export function checkReadings(readings) {
  const expected = ["btc_bp", "btc_host", "btc_bp", "btc_host", "btc_host", "btc_bp", "A_to_B", "B_to_A"];
  assert.equal(readings.length, expected.length);
  readings.forEach((value, i) => {
    const name = expected[i];
    assert.equal(value.side, i < 2 ? "Single" : i % 2 ? "B" : "A");
    assert.deepEqual(value.path, i < 6 ? [name] : ["repeater_0__next_bypass_repeater", name]);
    assert.deepEqual([value.module, value.cell, value.pin], i < 6
      ? ["bsg_tag_client_width_p9_default_p0", "_14_", "Q"]
      : ["bsg_two_fifo_width_p62", "_18_", "ZN"]);
    assert.equal(value.values.length, 3);
    for (const [k, number] of value.values.entries()) {
      assert.ok(Number.isFinite(number) && Math.abs(number - clocks[name][k]) <= 1e-5,
        "Mismatch with OpenSTA at " + name + " " + ["arrival", "required", "slack"][k] + " " + number);
    }
  });
}

export const openStaBudgets = Object.freeze({
  launch: 5000, startToDirectory: 5000, joinToDirectory: 1000, overview: 1000, startToOverview: 5000,
  index: 60000, ready: 60000, autoTiming: 1000, localClock: 100, submit: 30,
  openModule: 1000, selectInstance: 1000, directory: 500, expand: 500, choose: 500, focus: 400,
  enterCompare: 2000, exitCompare: 1000, inspect: 500, inspectTcl: 1000, refresh: 500
});

export function checkOpenSta(report) {
  assert.ok(Number.isFinite(report.shellStartMs) && report.shellStartMs > 0 && report.shellStartMs < 1000,
    "Missing or late Tcl startup");
  assert.equal(report.topModule, "bsg_chip");
  assert.equal(report.overviewNodes, 18);
  const { elapsed, ...stages } = report.progress;
  assert.match(elapsed, /^[1-9]\d*s$/);
  assert.deepEqual(stages, {
    index: { caption: "Shell · Indexing hierarchy", indeterminate: true, passive: true },
    timing: { caption: "Shell · Preparing timing", indeterminate: true, passive: true },
    finished: true
  });
  assert.equal(report.sha256, referenceHash);
  assert.equal(report.sta.sha256, report.sha256);
  assert.match(report.sta.staRunId, /^opensta-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i);
  assert.ok(report.sta.version && report.sta.clocks === 8 && report.sta.libraries === 23);
  assert.ok(Number.isFinite(report.sta.wns) && Math.abs(report.sta.wns + 143.36808777) < 0.001);
  assert.deepEqual(report.census, { standardCells: 1037274, macroCells: 220, modules: 495 });
  assert.deepEqual(report.boundaries, [["bsg_chip", 53], ...Array(5).fill(["bsg_tag_client_width_p9_default_p0", 6]),
    ...Array(2).fill(["bsg_two_fifo_width_p62", 5])]);
  // Only 16 of the 37 tagged pins are in the focused cone, rendered
  // initially and after Compare. Whole and A/B must resolve every tag.
  assert.deepEqual(report.partial, Array(3).fill(["bsg_tag_client_width_p9_default_p0", "single", 37, 16, 21, 0]));
  assert.ok(report.overlays.every(row => Number.isFinite(row.elapsedMs) && row.elapsedMs >= 0));
  checkReadings(report.readings);
  for (const reading of report.readings) {
    const path = JSON.stringify(reading.path);
    assert.ok(report.overlays.some(row => JSON.stringify(row.occurrencePath) === path), "Missing timing RPC for " + path);
  }
  const metrics = report.latency = {};
  const misses = [];
  for (const [action, deadlineMs] of Object.entries(openStaBudgets)) {
    const minimum = { submit: 2, selectInstance: 2, directory: 6, choose: 6, enterCompare: 3, exitCompare: 3,
      inspect: 8, inspectTcl: 8 }[action] || 1;
    const values = report.samples[action];
    assert.ok(Array.isArray(values) && values.length >= minimum &&
      [...values].every(ms => Number.isFinite(ms) && ms > 0), "Missing or invalid " + action);
    const maxMs = Math.max(...values);
    metrics[action] = { maxMs, count: values.length, deadlineMs };
    if (maxMs >= deadlineMs) misses.push(action + " " + maxMs);
  }
  assert.deepEqual(misses, [], "OpenSTA interaction deadlines exceeded " + misses.join(", "));
  metrics.frames = checkInteractionFrames(report.interaction);
  metrics.gestures = checkBackgroundGestures(report.gestures);
  return metrics;
}
