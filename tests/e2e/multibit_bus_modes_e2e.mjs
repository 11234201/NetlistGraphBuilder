import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";
import { NETLIST_BUS_PROJECTION_VERSION } from "../../src/domains/netlist/netlist_bus_projection.js";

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
  assert.deepEqual(golden.projection, { connectionMode: "bus", version: NETLIST_BUS_PROJECTION_VERSION });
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

  for (const [range, first, second] of [["7:0", "7:4", "3:0"], ["4:11", "4:7", "8:11"]]) {
    const aliasPage = await browser.newPage({ viewport: { width: 1440, height: 980 }, acceptDownloads: true });
    const aliasErrors = [];
    aliasPage.on("pageerror", error => aliasErrors.push(error.message));
    await aliasPage.goto(url);
    const aliasCanvas = aliasPage.locator("#schematicMount");
    await aliasCanvas.locator("svg").waitFor();
    await aliasPage.locator("#fileInput").setInputFiles({ name: "reordered_alias.v", mimeType: "text/plain",
      buffer: Buffer.from(`module top(input [${range}] a,output [7:0] y);
        assign y={a[${second}],a[${first}]}; endmodule`) });
    const split = aliasCanvas.locator(".node.bus-adapter.split");
    await split.waitFor();
    assert.equal(await aliasPage.locator("#showAliasesInput").isChecked(), false);
    const expectedTaps = [["y[3:0]", `[${first}]`], ["y[7:4]", `[${second}]`]];
    const paintedTaps = await split.locator("[data-tap-pin]").evaluateAll(taps => taps.map(tap => [
      tap.dataset.busTapNet, tap.querySelector(".bus-tap-label").textContent
    ]));
    assert.deepEqual(paintedTaps, expectedTaps, "Split captions identify source bits after alias reordering");
    assert.equal(await split.locator("[data-bus-common-net]").getAttribute("data-bus-common-net"), `a[${range}]`);

    await aliasPage.locator("#fitButton").click();
    await split.locator(".bus-adapter-hit").click({ position: { x: 2, y: 2 } });
    const mapping = aliasPage.locator('#inspectorPanel [data-bus-mapping="split"]');
    await mapping.waitFor();
    const row = pin => mapping.locator(`[data-bus-mapping-pin=${JSON.stringify(pin)}]`);
    assert.deepEqual((await row("in").locator("td").allTextContents()).slice(0, 2), [`[${range}]`, `a[${range}]`]);
    for (const [index, [net, bits]] of expectedTaps.entries()) {
      assert.deepEqual((await row(String(index + 1)).locator("td").allTextContents()).slice(0, 2), [bits, net],
        "Inspector and the visible Split agree on each source interval and destination signal");
    }

    const aliasExport = aliasPage.locator("#exportSvgButton");
    await reveal(aliasExport);
    const aliasDownload = aliasPage.waitForEvent("download");
    await aliasExport.click();
    const aliasSvg = await readFile(await (await aliasDownload).path(), "utf8");
    const exported = await aliasPage.evaluate(text => {
      const document = new DOMParser().parseFromString(text, "image/svg+xml");
      const split = document.querySelector(".node.bus-adapter.split");
      return { commonNet: split.querySelector("[data-bus-common-net]").getAttribute("data-bus-common-net"),
        taps: [...split.querySelectorAll("[data-tap-pin]")].map(tap => [
          tap.getAttribute("data-bus-tap-net"), tap.querySelector(".bus-tap-label").textContent
        ]) };
    }, aliasSvg);
    assert.equal(exported.commonNet, `a[${range}]`);
    assert.deepEqual(exported.taps, paintedTaps, "SVG export retains the same visible source-bit captions");
    assert.deepEqual(aliasErrors, []);
    await aliasPage.close();
  }
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });

console.log("Bus and bit layouts passed in Single and Compare, including scope isolation, refresh/re-entry, history, append, Golden restore, and reordered-alias Split captions/Inspector/SVG export.");
