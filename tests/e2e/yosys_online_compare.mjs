import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { diagnosticStep } from "./acceptance_diagnostics.mjs";

// Scope the assertion to the committed document on each side. The two
// selectors in the snapshot dialog only describe the user's draft.
async function readScope(evaluate, side, revision) {
  const fields = await evaluate(String.raw`
    set info [result ${side ? "--side " + side : ""} design info]
    if {[dict get $info moduleName] ne $::core} {error "Compare left the specialized core"}
    set scope [dict get $info providerScope]
    join [list [dict get $info documentId] [dict get $info moduleName] [dict get $info sourceRevision] \
      [dict get $info page] [dict get $info mode] [expr {[dict exists $info activeSide] ? [dict get $info activeSide] : {}}] \
      [dict get $info occurrence rootModuleName] [dict get $info occurrence occurrencePath] \
      [dict get $scope designId] [dict get $scope moduleName] [dict get $scope sourceRevision] \
      [dict get $scope rootModuleName] [dict get $scope occurrencePath]] "\t"`);
  const [documentId, moduleName, sourceRevision, ...context] = fields.split("\t");
  assert.ok(documentId);
  assert.match(moduleName, /core_pipe_large/);
  assert.equal(Number(sourceRevision), revision);
  assert.deepEqual(context, ["p1", side ? "Compare" : "Single", side, "soc_opt_demo", "u_core",
    "yosys-reference", moduleName, String(revision), "soc_opt_demo", "u_core"]);
  return { documentId, moduleName, revision: Number(sourceRevision) };
}

async function rejectHistoricalSelection({ evaluate, gate, shell, stderr, events, refreshIndex }, historical) {
  diagnosticStep(shell, "history-rejected");
  try {
    const index = events.length;
    assert.ok(events.slice(refreshIndex).every(e => e.cleared), "Unexpected selection during refresh or Compare startup");
    const selection = await evaluate(String.raw`
      set gate [encoding convertfrom utf-8 [binary format H* ${Buffer.from(gate).toString("hex")}]]
      set obj [dict get [result --side A selection set $gate] selection]
      join [list [dict get $obj documentId] [dict get $obj side] [dict get $obj sourceRevision] \
        [dict get $obj kind] [dict get $obj name]] "\t"`);
    assert.deepEqual(selection.split("\t"), [historical.documentId, "A", "6", "cell", gate]);
    const deadline = performance.now() + 10000;
    while (performance.now() < deadline) {
      const event = events.slice(index).find(e => e.side === "A" && e.pageId === "p1" && e.gate === gate && e.revision === 6);
      if (!event) { await sleep(30); continue; }
      const { requestId } = event;
      assert.deepEqual([event.root, event.path, event.moduleName, event.kind, event.localId],
        ["soc_opt_demo", "u_core", historical.moduleName, "cell", gate]);
      assert.match(requestId, /^shell-selection-\d+-\d+$/);
      const receipt = await evaluate(`
        set r [::yosys_ngb::LastSelectionReceipt $::qa_state_file]
        if {[dict exists $r id] && [dict get $r id] eq "${requestId}"} {
          list [dict get $r event] [dict get $r code]
        }`);
      if (receipt) {
        assert.equal(receipt, "control.failed STALE_REVISION");
        const warning = stderr().split("\n").slice(0, -1)
          .filter(line => line.startsWith("{") && line.includes(requestId)).map(JSON.parse)
          .find(row => row.runtime === "yosys-adapter" && row.details?.requestId === requestId);
        if (warning) {
          const d = warning.details;
          assert.deepEqual([warning.level, d.operation, d.code, d.pageId, d.side, d.documentRevision, d.liveRevision],
            ["warning", "adapter.control", "STALE_REVISION", "p1", "A", 6, 7]);
          assert.deepEqual([d.documentId, d.moduleName, d.rootModuleName, d.occurrencePath],
            [historical.documentId, historical.moduleName, "soc_opt_demo", ["u_core"]]);
          assert.equal(d.error.name, "ProviderError");
          assert.ok(d.error.stack);
          return event;
        }
      }
      await sleep(30);
    }
    assert.fail("Missing historical selection rejection or diagnostic for side A");
  } finally { diagnosticStep(shell, ""); }
}

export async function verifySnapshotCompare(options) {
  const { page, evaluate, measure } = options;
  const live = await readScope(evaluate, "", 7);
  const liveSelection = () => evaluate("dict get [result selection get] selection");
  const before = await liveSelection();
  await page.getByRole("button", { name: "Snapshots", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Live Snapshot Compare" });
  await dialog.locator('[data-snapshot-revision="left"]').selectOption("6");
  await dialog.locator('[data-snapshot-revision="right"]').selectOption("7");
  await dialog.locator("[data-snapshot-module]").fill(live.moduleName);
  await dialog.locator("[data-snapshot-root]").fill("soc_opt_demo");
  await dialog.locator("[data-snapshot-advanced] summary").click();
  await dialog.locator("[data-snapshot-occurrence]").fill('["u_core"]');
  await measure("compare", async () => {
    await dialog.locator("[data-snapshot-compare]").click();
    await page.locator('.provider-snapshot-panel[aria-busy="false"]').waitFor({ state: "attached", timeout: 120000 });
    assert.equal(await page.locator("[data-snapshot-status]").textContent(), "Snapshot pair ready");
    await page.waitForFunction(() =>
      ["left", "right"].every(side => {
        const mount = document.getElementById(side + "SchematicMount");
        const view = mount?.__ngbViewportInspect?.();
        return mount?.getClientRects().length && (mount.querySelector(".search-first-empty") || (view && !view.painting));
      }), null, { timeout: 120000 });
  });
  const a = await readScope(evaluate, "A", 6), b = await readScope(evaluate, "B", 7);
  assert.equal(a.moduleName, live.moduleName);
  assert.equal(b.moduleName, live.moduleName);
  assert.equal(new Set([a.documentId, b.documentId, live.documentId]).size, 3);
  const rejected = await rejectHistoricalSelection(options, a);
  assert.equal(await evaluate("dict get [result --side B selection get] selection"), "");
  await measure("single", async () => {
    await page.locator('#compareButton[aria-pressed="true"]').click();
    await page.waitForFunction(() => {
      const mount = document.getElementById("schematicMount"), view = mount?.__ngbViewportInspect?.();
      return mount?.getClientRects().length && view?.backend === "canvas" && !view.painting && view.visibleNodeCount > 0 &&
        document.querySelector("#comparePanel").hidden && /displayed rev 7\b/.test(document.querySelector(".live-provider-revision")?.textContent);
    }, null, { timeout: 120000 });
  });
  const single = await readScope(evaluate, "", 7);
  assert.deepEqual(single, live);
  assert.equal(await liveSelection(), before, "Side A selection must not replace the live Single selection");
  assert.deepEqual(options.events.slice(options.refreshIndex).filter(e => !e.cleared), [rejected],
    "Only the deliberately rejected historical selection may be forwarded");
  return { moduleName: live.moduleName, sideA: a.revision, sideB: b.revision, single: single.revision,
    staleRejected: true, rejectedGate: rejected.gate };
}
