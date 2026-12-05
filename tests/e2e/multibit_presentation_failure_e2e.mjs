import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = ["top", "peer"].map(name => `module ${name}(input [3:0] a,output [3:0] y); assign y=a; endmodule`).join("\n");
async function reveal(target) {
  for (const menu of await target.locator("xpath=ancestor::details").all()) {
    if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
  }
}
async function select(page, selector, value) {
  const target = page.locator(selector);
  await reveal(target);
  await target.selectOption(value);
  if (await page.locator("#settingsMenu").evaluate(element => element.open)) await page.locator("#settingsMenu > summary").click();
}

await runBrowserTest(async ({ browser, url }) => {
  for (const compare of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 980 }, acceptDownloads: true });
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(url);
    await page.locator("#fileInput").setInputFiles({ name: "projection.v", mimeType: "text/plain", buffer: Buffer.from(source) });
    await page.locator('#schematicMount .edge[data-bus-width="4"]').first().waitFor({ state: "attached" });
    await select(page, "#layoutProviderSelect", "elk-layered");
    await page.locator("#statusBar").filter({ hasText: /Ready.*ELK/i }).waitFor();
    if (compare) {
      await page.locator("#compareButton").click();
      await page.locator("#statusBar").filter({ hasText: "Compare ready" }).waitFor();
    }
    const mountIds = compare ? ["leftSchematicMount", "rightSchematicMount"] : ["schematicMount"];
    await page.evaluate(mountIds => {
      window.previousProjectionDom = mountIds.map(id => document.getElementById(id).querySelector("svg"));
      const Elk = window.ELK;
      window.projectionInjection = { next: "delay", releases: [] };
      window.ELK = class TestElk extends Elk {
        async layout(...args) {
          const injection = window.projectionInjection;
          if (injection.next === "pass") return super.layout(...args);
          if (injection.next === "delay") await new Promise(resolve => injection.releases.push(resolve));
          throw Object.assign(new Error("Injected connection layout failure", { cause: new Error("Original projection route error") }),
            { code: "TEST_CONNECTION_LAYOUT_FAILURE" });
        }
      };
    }, mountIds);
    await select(page, "#netlistConnectionModeSelect", "bits");
    await page.waitForFunction(() => window.projectionInjection.releases.length > 0);
    await select(page, "#netlistConnectionModeSelect", "bus");
    await page.evaluate(() => {
      for (const release of window.projectionInjection.releases) release();
      window.projectionInjection.next = "fail";
    });
    await select(page, "#netlistConnectionModeSelect", "bits");
    await page.locator("#statusBar").filter({ hasText: "Layout failed: Injected connection layout failure" }).waitFor();
    assert.equal(await page.locator("#netlistConnectionModeSelect").inputValue(), "bus");
    assert.equal(await page.evaluate(ids => ids.every((id, index) => document.getElementById(id).querySelector("svg") === window.previousProjectionDom[index]), mountIds), true);
    for (const id of mountIds) assert.equal(await page.locator(`#${id} .edge[data-bus-width="4"]`).count(), 1);
    if (!compare) assert.equal(await page.locator("#saveGoldenButton").isDisabled(), false);
    if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
    const row = page.locator("#processLogList li.level-error").filter({ hasText: "Injected connection layout failure" });
    assert.equal(await row.count(), 1, "cancelled requests must not add failure logs");
    await row.locator("summary").click();
    const details = JSON.parse(await row.locator("pre").textContent());
    assert.equal(details.setting, "connectionMode");
    assert.equal(details.connectionMode, "bits");
    assert.equal(details.outcome, "retained-workspace");
    assert.equal(details.operation, "layout.provider");
    assert.equal(details.code, "layout.provider-failed");
    assert.equal(details.view, compare ? "compare" : "single");
    assert.ok(details.documentId && Number.isInteger(details.requestId));
    assert.ok(details.jobId || compare && details.jobs?.length === 2);
    assert.equal(details.error.code, "TEST_CONNECTION_LAYOUT_FAILURE");
    assert.equal(details.error.cause.message, "Original projection route error");
    assert.match(details.error.stack, /TestElk.layout/);
    const pending = page.waitForEvent("download");
    await page.locator("#exportProcessLogButton").click();
    const log = (await readFile(await (await pending).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
    assert.deepEqual(log.find(entry => entry.details?.error?.code === "TEST_CONNECTION_LAYOUT_FAILURE")?.details, details);
    await page.locator("#toggleProcessLogButton").click();
    await page.evaluate(() => { window.projectionInjection.next = "pass"; });
    await select(page, "#netlistConnectionModeSelect", "bits");
    for (const id of mountIds) await page.waitForFunction(id => document.querySelectorAll(`#${id} .node`).length === 8, id);
    await page.locator("#moduleBackButton").click();
    for (const id of mountIds) await page.waitForFunction(id => document.querySelectorAll(`#${id} .node`).length === 2, id);
    assert.equal(await page.locator("#netlistConnectionModeSelect").inputValue(), "bus");
    await page.locator("#moduleForwardButton").click();
    for (const id of mountIds) await page.waitForFunction(id => document.querySelectorAll(`#${id} .node`).length === 8, id);
    assert.equal(await page.locator("#netlistConnectionModeSelect").inputValue(), "bits");
    assert.deepEqual(errors, []);
    await page.close();
  }
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });

console.log("Single/Compare connection cancellation, failure retention, Log/JSONL, recovery and history passed.");
