import assert from "node:assert/strict";
import { compactViewport, importDesign, macro, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

const code = "netlist.inspector-list-unavailable";

async function injectPageFailure(page) {
  await page.route("**/src/ui/objectDetailsPanel.js", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace(/function renderPinSignals\([^\n]*\) \{/, '$&\n' + [
      '  if (globalThis.failInspectorPage && pages["pin-signals"] === 1) {',
      '    globalThis.pageFailures = (globalThis.pageFailures || 0) + 1;',
      '    throw Object.assign(new Error("Injected pin page failure", {',
      '      cause: new Error("Missing pin group #" + globalThis.pageFailures)',
      '    }), { code: "TEST_PIN_PAGE" });',
      '  }'
    ].join("\n"));
    await route.fulfill({ response, body });
  });
}

async function checkPageFailure({ page, inspector }) {
  await importDesign(page, "inspector_failure.v", macro(103, 8));
  const cell = page.locator('#schematicMount [data-node-id="cell:one103"] .node-shape');
  await cell.waitFor();
  await page.locator("#fitButton").click();
  await cell.click();
  const signals = inspector.locator('[data-object-connections] [data-inspection-list="pin-signals"]');
  const rows = signals.locator(".pin-signal-table > tbody > tr");
  const status = inspector.locator("[data-inspector-copy-status]");
  const next = signals.getByRole("button", { name: "Next", exact: true });

  // One warning for a run of failures. After recovery the same page can
  // report a new failure without duplicating either incident.
  for (const attempts of [2, 1]) {
    const mounted = await signals.elementHandle();
    await page.evaluate(() => { globalThis.failInspectorPage = true; });
    for (let attempt = 0; attempt < attempts; attempt++) {
      await next.click();
      assert.equal(await status.textContent(), "Could not display this list.");
      assert.ok(await mounted.evaluate(list => list.isConnected), "keep the last successfully rendered table");
      assert.equal(await rows.count(), 100);
      assert.equal(await rows.first().locator("th code").innerText(), "P0");
      assert.equal(await signals.locator("[data-current-page]").getAttribute("data-current-page"), "1");
      assert.equal(await inspector.locator("[data-selection-label]").innerText(), "one103");
    }
    await page.evaluate(() => { globalThis.failInspectorPage = false; });
    await next.click();
    assert.equal(await rows.count(), 3);
    assert.equal(await rows.first().locator("th code").innerText(), "P100");
    assert.equal(await rows.last().locator("th code").innerText(), "Y");
    assert.equal(await status.textContent(), "");
    if (attempts === 2) await signals.getByRole("button", { name: "Previous", exact: true }).click();
  }
  assert.equal(await page.evaluate(() => globalThis.pageFailures), 3);
  const { visible, entries } = await readFailureLog(page, "warning", code, 2);
  for (const details of visible) {
    assert.equal(details.code, code);
    assert.equal(details.operation, "netlist.inspector.list");
    assert.equal(details.tab, "connections");
    assert.equal(details.group, "pin-signals");
    assert.equal(details.view, "single");
    assert.equal(details.side, null);
    assert.equal(details.sessionId, "single:primary");
    assert.ok(details.documentId && details.documentRevision != null);
    assert.deepEqual(details.occurrencePath, []);
    assert.equal(details.objectKind, "cell");
    assert.equal(details.objectId, "cell:one103");
    assert.equal(details.outcome, "selection retained");
    assert.equal(details.error.code, "TEST_PIN_PAGE");
    assert.equal(details.error.message, "Injected pin page failure");
    assert.match(details.error.stack, /renderPinSignals/);
  }
  assert.deepEqual(visible.map(item => item.error.cause.message).sort(), ["Missing pin group #1", "Missing pin group #3"]);
  const exported = entries.filter(entry => entry.details?.code === code);
  assert.equal(exported.length, 2);
  assert.ok(exported.every(entry => entry.level === "warning" && entry.phase === "navigation"));
  for (const details of visible) assert.deepEqual(exported.find(entry =>
    entry.details.error.cause.message === details.error.cause.message)?.details, details);
}

await runInspectorCases({ run: checkPageFailure, setup: injectPageFailure, viewport: compactViewport });

console.log("Inspector pin list failure, recovery and Log export passed");
