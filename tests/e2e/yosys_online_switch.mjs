import assert from "node:assert/strict";
import { interact, ready } from "./yosys_online_measure.mjs";
import { verifySnapshotCompare } from "./yosys_online_compare.mjs";

async function switchViews({ page, evaluate, measure, gate }, turn) {
  const mode = page.locator("#netlistConnectionModeSelect");
  const check = async (view, wiring) => {
    assert.equal(await mode.inputValue(), wiring);
    assert.equal(await evaluate("checkCore 6; set f [result focus list]; " +
      "if {[dict get $f roots] ne [list $pathId]} {error \"Lost focus root\"}; dict get $f mode"), view);
  };
  await measure("focused-" + turn, async () => {
    assert.equal(await evaluate("dict get [result focus replace $pathGate] mode", "focus"), "focused");
    await ready(page);
  });
  await check("focused", "bus");
  const counts = [];
  for (const wiring of ["bits", "bus"]) {
    counts.push(await measure(wiring + "-" + turn, async () => {
      const previous = await page.locator("#schematicMount > :first-child").elementHandle();
      await mode.selectOption(wiring, { force: true });
      await page.waitForFunction(old => !old.isConnected, previous);
      await previous.dispose();
      return ready(page);
    }));
    await check("focused", wiring);
  }
  assert.ok(counts[0] > counts[1], "Bits did not expand the focused bus lanes");
  let requestId, receiptId;
  const submit = async () => {
    requestId = await evaluate("set job [dict get [wb --async view whole] requestId]", "whole-ticket");
    assert.match(await evaluate("clock milliseconds", "local-clock"), /^\d+$/);
    // The local command must return before even a subsequent status query
    // sees the Whole commit. The terminal receipt belongs to the same job.
    assert.match(await evaluate("dict get [wb job status $job] status", "status"), /^(queued|delivered|executing)$/);
  };
  const overlap = await measure("whole-" + turn, async () => {
    const observed = await interact(page, async () => {
      receiptId = await evaluate("set doneJob [wb job wait $job]; " +
        "if {[dict get $doneJob status] ne {committed} || [dict get $doneJob result mode] ne {whole}} {error {Whole failed}}; " +
        "dict get $doneJob requestId", "wait");
      assert.equal(receiptId, requestId);
    }, submit);
    await ready(page, true);
    return observed;
  });
  await check("whole", "bus");
  return { views: ["focused", "bits", "buses", "whole"], revision: 6, root: gate, requestId, receiptId, clockBeforeCommit: true, overlap };
}

export async function finishScenario(options) {
  const { page, evaluate, measure, evidence, refresh, displayed, available } = options;
  evidence.switches = [];
  for (const turn of [1, 2]) evidence.switches.push(await switchViews(options, turn));
  assert.ok(evidence.switches.some(s => s.overlap.panMs && s.overlap.zoomMs), "No interaction before Whole commit");
  await evaluate("result selection set $pathGate", "select-before-pass");
  assert.equal(await evaluate("dict get [result selection get] selection name"), options.gate);
  await displayed(6);
  let notificationMs;
  const overlap = await measure("opt-7", async () => {
    const start = performance.now();
    let ticket, notice, owner;
    const observed = await interact(page, () => {
      notice = available(7).then(() => { notificationMs = performance.now() - start; });
      owner = evaluate("set endOpt [qa_wait_owner $opt]; list [dict get $endOpt id] [dict get $endOpt result sourceRevision]", "wait");
      return Promise.race([owner, notice]);
    }, async () => {
      ticket = await evaluate("set opt [qa_pass opt 0 1]", "pass-ticket");
      assert.equal(await evaluate("dict get [qa_wait_owner $opt started] event", "wait"), "control.started");
    });
    const [reply] = await Promise.all([owner, notice]);
    assert.equal(reply, ticket + " 7");
    await displayed(6);
    await evaluate("checkCore 6");
    return observed;
  });
  assert.ok(overlap.panMs && overlap.zoomMs, "No interaction before opt completed");
  const refreshInput = await measure("refresh-7", async () => {
    const input = await interact(page, () => displayed(7), refresh);
    await ready(page);
    return input;
  });
  assert.ok(refreshInput.panMs || refreshInput.zoomMs, "No old-view input during refresh");
  assert.equal(await evaluate("checkCore 7; dict get [result focus list] mode"), "whole");
  const compare = await verifySnapshotCompare(options);
  evidence.refresh = { before: 6, available: 7, displayed: 7, overlap, refreshInput, notificationMs, compare };
}
