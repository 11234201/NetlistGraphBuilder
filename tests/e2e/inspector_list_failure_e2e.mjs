import assert from "node:assert/strict";
import { compactViewport, importDesign, macro, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

const code = "netlist.inspector-list-unavailable";

async function injectPageFailure(page) {
  await page.route("**/src/ui/objectDetailsPanel.js", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace(/const \{ pin, direction, width, name \} = row;/, '$&\n' + [
      '  if (globalThis.failInspectorPage && index === 100) {',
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
  const status = signals.locator(".list-note > span");
  const go = signals.locator("[data-list-go]");
  const retry = signals.getByRole("button", { name: "Retry" });
  async function jump(value) {
    await go.fill(String(value));
    await go.press("Enter");
  }

  // One warning for a run of failures. After recovery the same page can
  // report a new failure without duplicating either incident.
  for (const attempts of [2, 1]) {
    const mounted = await rows.first().elementHandle();
    const before = await rows.count();
    await page.evaluate(() => { globalThis.failInspectorPage = true; });
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt === 0) await jump(101);
      else await retry.click();
      assert.equal(await status.textContent(), "Could not display this list.");
      assert.ok(await mounted.evaluate(list => list.isConnected), "keep the last successfully rendered table");
      assert.equal(await rows.count(), before);
      assert.equal(await rows.first().locator("th code").innerText(), "P0");
      assert.equal(await rows.first().getAttribute("data-list-index"), "0");
      assert.equal(await inspector.locator("[data-selection-label]").innerText(), "one103");
    }
    await page.evaluate(() => { globalThis.failInspectorPage = false; });
    await retry.click();
    await rows.locator('th code', { hasText: /^P100$/ }).waitFor();
    assert.equal(await rows.last().locator("th code").innerText(), "Y");
    assert.equal(await status.textContent(), "");
    if (attempts === 2) await jump(1);
  }
  assert.equal(await page.evaluate(() => globalThis.pageFailures), 3);
  // A failed reveal must not silently jump to the first filtered record
  // or replace the failure notice with a successful filter-clear message.
  const filter = signals.locator("[data-list-filter]");
  const direction = signals.locator("[data-list-category]");
  for (const mode of ["text", "direction"]) {
    if (mode === "text") await filter.fill("P0");
    else await direction.selectOption("output");
    await page.evaluate(() => { globalThis.failInspectorPage = true; });
    const result = await signals.evaluate(async host =>
      (await import("/src/ui/continuous_list.js")).continuousListAt(host).goTo(100));
    assert.equal(result, false);
    assert.equal(await status.textContent(), "Could not display this list.");
    assert.equal(await filter.inputValue(), mode === "text" ? "P0" : "");
    assert.equal(await direction.inputValue(), mode === "text" ? "" : "output");
    assert.equal(await rows.locator("th code").innerText(), mode === "text" ? "P0" : "Y");
    await page.evaluate(() => { globalThis.failInspectorPage = false; });
    await retry.click();
    assert.equal(await page.evaluate(() => document.activeElement.closest("[data-list-index]")?.dataset.listIndex), "100");
  }
  const { visible, entries } = await readFailureLog(page, "warning", code, 4);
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
    assert.match(details.error.stack, /objectDetailsPanel/);
    assert.ok(details.start <= 100 && details.end > 100);
  }
  assert.deepEqual(visible.map(item => item.error.cause.message).sort(), [1, 3, 4, 5].map(i => "Missing pin group #" + i));
  const exported = entries.filter(entry => entry.details?.code === code);
  assert.equal(exported.length, 4);
  assert.ok(exported.every(entry => entry.level === "warning" && entry.phase === "navigation"));
  for (const details of visible) assert.deepEqual(exported.find(entry =>
    entry.details.error.cause.message === details.error.cause.message)?.details, details);
}

async function injectFilterFailure(page) {
  await injectPageFailure(page);
  await page.route("**/src/ui/inspection_windows.js", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("textAt: long ? textAt : undefined", `textAt: long ? i => {
      if (ref === "pin-signals" && globalThis.failPinFilter && i === 2048) {
        if (globalThis.failPinFilter === "abort") throw new DOMException("Cancelled", "AbortError");
        throw new Error("Pin filter failed", { cause: new Error("Missing pin text") });
      }
      return textAt(i);
    } : undefined`);
    await route.fulfill({ response, body });
  });
}

async function checkFilterFailure({ page, inspector }) {
  await importDesign(page, "filter_failure.v", macro(2052, 2));
  const cell = page.locator('#schematicMount [data-node-id="cell:one2052"] .node-shape');
  await cell.waitFor();
  await page.locator("#searchInput").fill("one2052");
  await page.locator("#searchResults [data-search-index]").first().click();
  const list = inspector.locator('[data-object-connections] [data-inspection-list="pin-signals"]');
  const input = list.locator("[data-list-filter]");
  const row = list.locator('[data-list-index="0"]');
  const retry = list.locator("[data-list-retry]");
  await row.waitFor();
  const original = await row.elementHandle();
  await page.evaluate(() => { globalThis.failPinFilter = "abort"; });
  await input.fill("P2048");
  await page.waitForFunction(() => document.querySelector('[data-inspection-list="pin-signals"] [data-list-filter]')?.value === "");
  assert.ok(await retry.isHidden());
  await page.evaluate(() => { globalThis.failPinFilter = true; });
  await input.fill("P2048");
  await retry.waitFor();
  await retry.click();
  await retry.waitFor();
  assert.ok(await original.evaluate(node => node.isConnected));
  await page.evaluate(() => { globalThis.failPinFilter = false; });
  await retry.click();
  await list.locator('[data-list-index="2048"]').waitFor();
  assert.equal(await input.inputValue(), "P2048");
  // Go To after a failed scan must abandon that query. If a later page
  // fails, Retry must redraw that page instead of rerunning the old filter.
  await input.fill("");
  await row.waitFor();
  await page.evaluate(() => { globalThis.failPinFilter = true; });
  await input.fill("P2048");
  await retry.waitFor();
  const go = list.locator("[data-list-go]");
  await go.fill("1");
  await go.press("Enter");
  assert.equal(await input.inputValue(), "");
  assert.ok(await retry.isHidden());
  await page.evaluate(() => { globalThis.failPinFilter = false; globalThis.failInspectorPage = true; });
  await go.fill("101");
  await go.press("Enter");
  await retry.waitFor();
  await page.evaluate(() => { globalThis.failInspectorPage = false; });
  await retry.click();
  await list.locator('[data-list-index="100"]').waitFor();
  assert.equal(await input.inputValue(), "");
  assert.equal(await page.evaluate(() => document.activeElement.closest("[data-list-index]")?.dataset.listIndex), "100");
  const { visible, entries } = await readFailureLog(page, "warning", code, 3);
  const [record, second] = visible.filter(details => details.stage === "filter");
  assert.ok(second && record.requestId !== second.requestId);
  assert.equal(visible.filter(details => details.error.code === "TEST_PIN_PAGE").length, 1);
  assert.equal(record.operation, "netlist.inspector.list");
  assert.equal(record.objectId, "cell:one2052");
  assert.equal(record.sessionId, "single:primary");
  assert.equal(record.group, "pin-signals");
  assert.equal(record.stage, "filter");
  assert.ok(record.requestId);
  assert.deepEqual([record.start, record.end, record.count], [2048, 2049, 2052]);
  assert.match(record.error.stack, /inspection_windows/);
  assert.equal(record.error.cause.message, "Missing pin text");
  const exported = entries.filter(entry => entry.details?.code === code);
  assert.equal(exported.length, visible.length);
  for (const details of visible) assert.deepEqual(exported.find(entry =>
    entry.details.requestId === details.requestId)?.details, details);
}

await runInspectorCases({ run: checkPageFailure, setup: injectPageFailure, viewport: compactViewport },
  { run: checkFilterFailure, setup: injectFilterFailure, timeout: 20000 });

console.log("Inspector pin list failure, recovery and Log export passed");
