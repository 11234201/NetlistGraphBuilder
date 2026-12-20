import { debugEditingUrl } from "./debug_editing_helpers.mjs";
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
  await page.goto(debugEditingUrl(url));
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
  const beforeSpacing = await canvas.locator("svg").elementHandle();
  await cellSpacing.fill("12");
  await cellSpacing.press("Tab");
  await page.waitForFunction(old => !old.isConnected, beforeSpacing);
  await beforeSpacing.dispose();
  assert.equal(await cellSpacing.inputValue(), "12");
  await expectWholePortSelection("Cell spacing");
  assert.equal(await page.locator("#wireSpacingNumberInput").count(), 0);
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
  // With a third module in a separate file, re-enter the same pair explicitly.
  await page.locator("#compareButton").click();
  const picker = page.getByRole("dialog", { name: "Choose module B" });
  await picker.waitFor();
  const peer = picker.locator("select");
  assert.equal(await peer.inputValue(), "");
  assert.deepEqual(await peer.locator("option:not([disabled])").evaluateAll(rows => rows.map(row => row.value)),
    ["peer", "appended"]);
  await peer.selectOption("peer");
  await picker.getByRole("button", { name: "Compare" }).click();
  await page.locator("#compareMount").waitFor();
  assert.equal(await page.locator("#leftModuleSelect").inputValue(), "top");
  assert.equal(await page.locator("#rightModuleSelect").inputValue(), "peer");
  await left.locator('[data-label="y_rep[0]"]').waitFor();
  await right.locator('[data-label="y_rep[0]"]').waitFor();
  await page.locator('#leftModuleSelect option[value="appended"]').waitFor({ state: "attached" });
  assert.equal(await mode.inputValue(), "bits");

  await page.locator("#compareButton").click();
  await page.locator("#compareMount").waitFor({ state: "hidden" });
  await page.locator("#fileInput").setInputFiles(fileURLToPath(new URL("../fixtures/multibit/11_split_bit_fanout.v", import.meta.url)));
  const inputSplit = canvas.locator('.node.bus-adapter.split:has([data-bus-tap-net="a[0]"])');
  const captions = () => inputSplit.locator(".bus-tap-label").allTextContents();
  await inputSplit.waitFor();
  assert.deepEqual(await captions(), ["[3]", "[2]", "[1]", "[0]"]);
  await canvas.locator('.edge[data-net="y1"]').first().dispatchEvent("pointerdown", { button: 0 });
  await page.locator("#setFocusedRootButton").click();
  await page.locator("#workspaceMode").filter({ hasText: "Focused" }).waitFor();
  await page.locator("#fitButton").click();
  assert.deepEqual(await captions(), ["[3]", "[1]", "[0]"], "Only a[2] feeds logic exclusively outside y1's cone");
  await inputSplit.locator(".bus-adapter-hit").click({ position: { x: 2, y: 2 } });
  const rows = page.locator('#inspectorPanel [data-bus-mapping="split"] tbody tr');
  await rows.first().waitFor();
  assert.deepEqual(await rows.locator("td:first-of-type").allTextContents(), ["[3:0]", "[3]", "[2]", "[1]", "[0]"]);
  assert.match(await rows.nth(1).innerText(), /Unused/);
  assert.match(await rows.nth(2).innerText(), /Outside view/);
  assert.match(await rows.nth(3).innerText(), /Unused/);
  assert.match(await rows.nth(4).innerText(), /a\[0\]/);
  await page.locator("#wholeViewButton").click();
  await inputSplit.locator('[data-bus-tap-net="a[2]"]').waitFor({ state: "attached" });
  assert.deepEqual(await captions(), ["[3]", "[2]", "[1]", "[0]"]);

  // Folding a multiply driven alias cannot prove which output supplies w[1].
  await page.locator("#fileInput").setInputFiles({ name: "ambiguous_split.v", mimeType: "text/plain",
    buffer: Buffer.from(`module ambiguous_split(input [3:0] a,b,output y,z);
      wire [3:0] w; OP_BUF u(.A(a),.Y(w)); OP_BUF v(.A(b),.Y(w));
      OP_BUF h(.A(w[0]),.Y(y)); assign z=w[1]; endmodule`) });
  const y = canvas.locator('.edge[data-net="y"]').first();
  await y.waitFor();
  await y.dispatchEvent("pointerdown", { button: 0 });
  await page.locator("#setFocusedRootButton").click();
  await page.locator("#workspaceMode").filter({ hasText: "Focused" }).waitFor();
  if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
  const warning = page.locator("#processLogList li").filter({ hasText: "bus display warning" });
  await warning.locator("summary").click();
  const details = JSON.parse(await warning.locator("pre").textContent());
  assert.equal(details.code, "netlist.bus-projection-partial");
  assert.equal(details.moduleName, "ambiguous_split");
  assert.deepEqual(details.diagnostics, [{ code: "bus-split-unresolved",
    reason: "unverified-source-positions", omittedSplitAdapters: 2 }]);
  const logDownload = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const log = (await readFile(await (await logDownload).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(log.filter(row => row.details?.code === details.code).map(row => row.details), [details]);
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

console.log("Bus and bit layouts passed in Single and Compare, including scope isolation, refresh/re-entry, history, append, Golden restore, Focused Split visibility and reordered-alias Split captions/Inspector/SVG export.");
