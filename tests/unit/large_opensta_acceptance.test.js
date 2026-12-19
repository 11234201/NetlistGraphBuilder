import test from "node:test";
import assert from "node:assert/strict";
import { checkOpenSta, openStaBudgets, referenceHash } from "../../tools/large_opensta_acceptance.mjs";

function evidence() {
  const values = {
    btc_bp: [0.082664, 2.111471, 2.028807], btc_host: [0.082664, 2.278888, 2.196224],
    A_to_B: [1.115305, 1.727395, 0.612089], B_to_A: [0.124150, 1.727406, 1.603256]
  };
  const names = ["btc_bp", "btc_host", "btc_bp", "btc_host", "btc_host", "btc_bp", "A_to_B", "B_to_A"];
  const module = "bsg_tag_client_width_p9_default_p0", deep = "bsg_two_fifo_width_p62";
  const readings = names.map((name, i) => ({
    side: i < 2 ? "Single" : i % 2 ? "B" : "A", module: i < 6 ? module : deep, values: [...values[name]],
    cell: i < 6 ? "_14_" : "_18_", pin: i < 6 ? "Q" : "ZN", path: i < 6 ? [name] : ["repeater_0__next_bypass_repeater", name]
  }));
  const interaction = { gaps: Array(200).fill(17), longTasks: [] };
  return {
    shellStartMs: 16, topModule: "bsg_chip", overviewNodes: 18,
    progress: {
      elapsed: "8s",
      index: { caption: "Shell · Indexing hierarchy", indeterminate: true, passive: true },
      timing: { caption: "Shell · Preparing timing", indeterminate: true, passive: true },
      finished: true
    },
    sha256: referenceHash, sta: { sha256: referenceHash, staRunId: "opensta-00f86966-1e3c-4bd6-96bc-d3954ed2932a",
      version: "2.6.2", clocks: 8, libraries: 23, wns: -143.368084 },
    census: { standardCells: 1037274, macroCells: 220, modules: 495 },
    overlays: readings.map(r => ({ occurrencePath: r.path, elapsedMs: 7 })),
    boundaries: [["bsg_chip", 53], ...Array(5).fill([module, 6]), [deep, 5], [deep, 5]],
    partial: Array(3).fill([module, "single", 37, 16, 21, 0]),
    readings, samples: Object.fromEntries(Object.keys(openStaBudgets).map(key => [key, Array(8).fill(1)])),
    interaction, gestures: { ...interaction, pans: 3, zooms: 3, elapsedMs: 3001 }
  };
}

test("OpenSTA acceptance binds the original netlist, exact pin triplets and both swapped scopes", () => {
  assert.equal(checkOpenSta(evidence()).inspect.count, 8);
  for (const change of [
    r => { delete r.progress; }, r => { r.progress.elapsed = ""; }, r => { r.progress.index.indeterminate = false; },
    r => { r.progress.timing.passive = false; }, r => { r.progress.finished = false; },
    r => { r.shellStartMs = 1000; }, r => { r.overviewNodes = 0; }, r => { r.sta.libraries--; },
    r => { r.sta.sha256 = "stale"; }, r => { r.sta.clocks = 0; }, r => { r.sta.wns = 0; },
    r => { r.census.standardCells--; }, r => { r.readings[4].values = r.readings[2].values; },
    r => { r.readings[4].values[1] += .00002; }, r => { r.readings.at(-1).path.reverse(); },
    r => { r.readings.pop(); }, r => { r.overlays.pop(); }, r => { r.partial[0][3]--; },
    r => { r.boundaries.push(["unknown", 1]); }, r => { r.readings[6].values[0] = NaN; }
  ]) {
    const report = evidence();
    change(report);
    assert.throws(() => checkOpenSta(report));
  }
});

test("cold startup, automatic overlays and every interactive action must be present and below budget", () => {
  assert.equal(openStaBudgets.ready, 60000);
  assert.equal(openStaBudgets.focus, 400);
  assert.equal(openStaBudgets.enterCompare, 2000);
  for (const [action, deadline] of Object.entries(openStaBudgets)) {
    const report = evidence();
    report.samples[action][0] = deadline;
    assert.throws(() => checkOpenSta(report), /deadlines exceeded/);
    delete report.samples[action];
    assert.throws(() => checkOpenSta(report), /Missing or invalid/);
  }
  const short = evidence();
  short.samples.inspect.pop();
  assert.throws(() => checkOpenSta(short), /inspect/);
});
