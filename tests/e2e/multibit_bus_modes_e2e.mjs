import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = await readFile(new URL("../fixtures/multibit/04_concat_replicate.v", import.meta.url), "utf8");

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const canvas = page.locator("#schematicMount");
  const mode = page.locator("#netlistConnectionModeSelect");
  const bus = canvas.locator('[data-node-id^="bus-port:"]');
  await page.goto(url);
  await canvas.locator("svg").waitFor();
  await page.locator("#fileInput").setInputFiles({
    name: "04_concat_replicate.v", mimeType: "text/plain", buffer: Buffer.from(`${source}\n${source.replace("module top", "module peer")}`)
  });
  await bus.first().waitFor();
  assert.equal(await mode.inputValue(), "bus");
  assert.equal(await canvas.locator('[data-kind="output"]').count(), 3);

  async function reveal(control) {
    for (const menu of await control.locator("xpath=ancestor::details").all()) {
      if (!await menu.evaluate((element) => element.open)) await menu.locator(":scope > summary").click();
    }
  }
  const aliases = page.locator("#showAliasesInput");
  const assign = canvas.locator('[data-kind="assign"]').first();
  await reveal(aliases);
  await aliases.check();
  await assign.waitFor({ state: "attached" });
  assert.equal(await canvas.locator(".wire-bridge").count(), 0, "Measured alias routes use unmarked crossings");
  const exportSvg = page.locator("#exportSvgButton");
  await reveal(exportSvg);
  const svgDownload = page.waitForEvent("download");
  await exportSvg.click();
  const svg = await readFile(await (await svgDownload).path(), "utf8");
  assert.doesNotMatch(svg, /class="wire-bridge"/);
  await reveal(aliases);
  await aliases.uncheck();
  await assign.waitFor({ state: "detached" });

  async function setMode(value) {
    await reveal(mode);
    await mode.selectOption(value);
  }
  await setMode("bits");
  await bus.first().waitFor({ state: "detached" });
  await canvas.locator('[data-label="y_rep[0]"]').waitFor();
  assert.equal(await canvas.locator('[data-kind="output"]').count(), 41);

  async function selectWholePort() {
    await page.locator("#searchInput").fill("");
    await page.locator("#searchInput").fill("a");
    const wholePort = page.locator("#searchResults .search-result")
      .filter({ has: page.locator(".search-result-label", { hasText: /^a$/ }) })
      .filter({ has: page.locator(".search-result-kind", { hasText: /^port$/i }) })
      .filter({ has: page.locator(".search-result-context", { hasText: / \/ top$/ }) });
    await wholePort.locator("[data-search-index]").click();
    await page.locator("#searchResults").waitFor({ state: "hidden" });
  }
  await selectWholePort();
  const selectedBits = canvas.locator('.node.is-selected[data-kind="input"]');
  async function expectWholePortSelection(context) {
    await page.waitForFunction(() => document.querySelectorAll('#schematicMount .node.is-selected[data-kind="input"]').length === 8);
    assert.equal(await selectedBits.count(), 8, `${context} keeps all eight bits highlighted`);
    assert.equal(await page.locator("#selectionDetails [data-selection-label]").innerText(), "a",
      `${context} keeps the whole-port Inspector`);
  }
  await expectWholePortSelection("Search");

  const cellSpacing = page.locator("#cellSpacingNumberInput");
  await reveal(cellSpacing);
  await cellSpacing.fill("12");
  await cellSpacing.press("Tab");
  await page.locator("#statusBar").filter({ hasText: "Cell spacing: 12px" }).waitFor();
  await expectWholePortSelection("Cell spacing");
  const wireSpacing = page.locator("#wireSpacingNumberInput");
  await reveal(wireSpacing);
  await wireSpacing.fill("28");
  await wireSpacing.press("Tab");
  await page.locator("#statusBar").filter({ hasText: "Wire spacing: 28px" }).waitFor();
  await expectWholePortSelection("Wire spacing");
  await page.locator("#statusBar").filter({ hasText: /^Ready/ }).waitFor();
  await expectWholePortSelection("Completed spacing render");
  if (await page.locator("#settingsMenu").evaluate((element) => element.open)) {
    await page.locator("#settingsMenu > summary").click();
  }

  await page.locator("#adjustLayoutButton").click();
  const bitShape = canvas.locator('[data-label="a[0]"] .node-shape').first();
  const box = await bitShape.boundingBox();
  assert.ok(box, "selected bit is on the canvas");
  assert.equal(await page.locator("#adjustLayoutButton").getAttribute("aria-pressed"), "true");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 38, box.y + box.height / 2 + 22, { steps: 4 });
  await page.mouse.up();
  await page.locator("#statusBar").filter({ hasText: "Layout overrides:" }).waitFor();
  await selectWholePort();
  await expectWholePortSelection("Search after Adjust drag");
  const reset = page.locator("#resetLayoutButton");
  await reveal(reset);
  await reset.waitFor({ state: "visible" });
  assert.equal(await reset.isDisabled(), false, "drag creates a position override");
  await reset.click();
  await page.waitForFunction(() => document.querySelector("#resetLayoutButton").disabled);
  await expectWholePortSelection("Reset overrides");
  await page.locator("#adjustLayoutButton").click();

  await page.reload();
  await canvas.locator('[data-label="y_rep[0]"]').waitFor();
  assert.equal(await mode.inputValue(), "bits");
  await setMode("bus");
  await bus.first().waitFor();
  assert.equal(await canvas.locator('[data-kind="output"]').count(), 3);

  const save = page.locator("#saveGoldenButton");
  for (const menu of await save.locator("xpath=ancestor::details").all()) {
    if (!await menu.evaluate((element) => element.open)) await menu.locator(":scope > summary").click();
  }
  const downloaded = page.waitForEvent("download");
  await save.click();
  const golden = JSON.parse(await readFile(await (await downloaded).path(), "utf8"));
  assert.equal(golden.version, 5);
  assert.deepEqual(golden.projection, { connectionMode: "bus", version: 3 });
  assert.equal(golden.layoutOptions.display.presentationPolicy.connectionMode, "bus");

  await page.locator("#moduleBackButton").evaluate((element) => element.click());
  await canvas.locator('[data-label="y_rep[0]"]').waitFor();
  assert.equal(await mode.inputValue(), "bits");
  await page.locator("#moduleForwardButton").evaluate((element) => element.click());
  await bus.first().waitFor();
  assert.equal(await mode.inputValue(), "bus");

  await page.locator("#compareButton").evaluate((element) => element.click());
  const left = page.locator("#leftSchematicMount"), right = page.locator("#rightSchematicMount");
  await left.locator('[data-node-id^="bus-port:"]').first().waitFor();
  await right.locator('[data-node-id^="bus-port:"]').first().waitFor();
  await setMode("bits");
  await left.locator('[data-label="y_rep[0]"]').waitFor();
  await right.locator('[data-label="y_rep[0]"]').waitFor();
  await page.locator("#compareButton").evaluate((element) => element.click());
  await page.locator("#compareMount").waitFor({ state: "hidden" });
  await bus.first().waitFor();
  assert.equal(await mode.inputValue(), "bus", "Compare mode must not replace the hidden Single preference");
  await page.locator("#compareButton").evaluate((element) => element.click());
  await left.locator('[data-label="y_rep[0]"]').waitFor();
  await right.locator('[data-label="y_rep[0]"]').waitFor();
  assert.equal(await mode.inputValue(), "bits");
  await setMode("bus");
  await left.locator('[data-node-id^="bus-port:"]').first().waitFor();
  await page.locator("#moduleBackButton").evaluate((element) => element.click());
  await left.locator('[data-label="y_rep[0]"]').waitFor();
  assert.equal(await mode.inputValue(), "bits");
  await page.locator("#moduleForwardButton").evaluate((element) => element.click());
  await left.locator('[data-node-id^="bus-port:"]').first().waitFor();
  assert.equal(await mode.inputValue(), "bus");
  await setMode("bits");
  await left.locator('[data-label="y_rep[0]"]').waitFor();
  await right.locator('[data-label="y_rep[0]"]').waitFor();
  await page.reload();
  await bus.first().waitFor();
  assert.equal(await mode.inputValue(), "bus", "refresh restores the Single scope");
  await page.locator("#compareButton").evaluate((element) => element.click());
  await left.locator('[data-label="y_rep[0]"]').waitFor();
  await right.locator('[data-label="y_rep[0]"]').waitFor();
  assert.equal(await mode.inputValue(), "bits", "Compare mode survives refresh and re-entry without Show Path");
  await page.locator("#goldenInput").setInputFiles({
    name: "bus-golden.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(golden))
  });
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Loaded Golden"));
  await bus.first().waitFor();
  assert.equal(await mode.inputValue(), "bus");
  await page.locator("#addDesignInput").setInputFiles({ name: "appended.v", mimeType: "text/plain",
    buffer: Buffer.from("module appended(input x, output y); assign y=x; endmodule") });
  await page.locator("#statusBar").filter({ hasText: /Loaded .*3 module\(s\)/ }).waitFor();
  assert.equal(await mode.inputValue(), "bus");
  await page.locator("#compareButton").evaluate((element) => element.click());
  await page.locator("#compareMount").waitFor();
  await page.locator('#leftModuleSelect option[value="appended"]').waitFor({ state: "attached" });
  assert.equal(await mode.inputValue(), "bits");
  assert.deepEqual(errors, []);
  await page.close();
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });

console.log("Bus and bit layouts passed in Single and Compare, including scope isolation, refresh/re-entry, history, append, and Golden restore.");
