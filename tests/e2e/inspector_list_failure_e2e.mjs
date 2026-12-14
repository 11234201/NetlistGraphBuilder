import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const pins = Array.from({ length: 102 }, (_, index) => ".P" + index + "(a)").join(",");
const source = "module pin103(input [7:0] a, output y); CUSTOM_MACRO one103(" + pins + ",.Y(y)); endmodule";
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

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, acceptDownloads: true });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.stack));
  await injectPageFailure(page);
  const entry = new URL(url);
  entry.searchParams.set("renderer", "svg");
  await page.goto(entry.href);
  await page.locator("#schematicMount svg").waitFor();
  await page.locator("#fileInput").setInputFiles({
    name: "inspector_failure.v", mimeType: "text/plain", buffer: Buffer.from(source)
  });
  const cell = page.locator('#schematicMount [data-node-id="cell:one103"] .node-shape');
  await cell.waitFor();
  await page.locator("#fitButton").click();
  await cell.click();
  const inspector = page.locator("#selectionDetails");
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
  if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
  const warnings = page.locator("#processLogList li.level-warning").filter({ hasText: code });
  await warnings.nth(1).waitFor();
  assert.equal(await warnings.count(), 2);
  const visible = [];
  for (const warning of await warnings.all()) {
    await warning.locator("summary").click();
    const details = JSON.parse(await warning.locator("pre").innerText());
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
    visible.push(details);
  }
  assert.deepEqual(visible.map(item => item.error.cause.message).sort(), ["Missing pin group #1", "Missing pin group #3"]);
  const download = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const entries = (await readFile(await (await download).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  const exported = entries.filter(entry => entry.details?.code === code);
  assert.equal(exported.length, 2);
  assert.ok(exported.every(entry => entry.level === "warning" && entry.phase === "navigation"));
  for (const details of visible) assert.deepEqual(exported.find(entry =>
    entry.details.error.cause.message === details.error.cause.message)?.details, details);
  assert.deepEqual(errors, []);
}, { root, chromium, executablePath: process.env.NGB_CHROME || process.env.NGB_BROWSER_PATH });

console.log("Inspector pin list failure, recovery and Log export passed");
