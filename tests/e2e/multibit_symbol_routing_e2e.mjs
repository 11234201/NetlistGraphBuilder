import { debugEditingUrl } from "./debug_editing_helpers.mjs";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const fixture = (name) => readFile(new URL(`../fixtures/multibit/${name}`, import.meta.url), "utf8");
const screenshotDir = process.env.NGB_P8_SCREENSHOTS;
const vectorMuxSource = await fixture("01_vector_mux.v");
const vectorMuxConfig = await fixture("01_vector_mux_cell_config.json");
const gateMuxSource = `module top(input a, b, sel, output y);
  OP_MUX gate_mux (.A(a), .B(b), .SEL(sel), .Y(y));
endmodule`;
const gateMuxConfig = JSON.stringify({
  kind: "netlist-cell-config", version: 1,
  cells: { OP_MUX: { gateKind: "MUX", pins: { A: "input", B: "input", SEL: "input", Y: "output" } } }
});
const arithmeticSource = `module add32(input [31:0] a, b, output [31:0] y);
  assign y = a + b;
endmodule`;
const boundarySource = `module top(input a, b, s, input [1:0] wide, output y, z, bad, nested);
  OP_AND and_gate (.A(a), .B(b), .Y(y));
  OP_INV inv_gate (.A(y), .Y(z));
  OP_MUX broken_mux (.A(a), .B(b), .SEL(wide), .Y(bad));
  GTECH_MUX2 hierarchy (.A(a), .B(b), .S(s), .Z(nested));
endmodule
module GTECH_MUX2(input A, B, S, output Z);
  assign Z = S ? B : A;
endmodule`;

function file(name, contents) {
  return { name, mimeType: name.endsWith(".json") ? "application/json" : "text/plain", buffer: Buffer.from(contents) };
}

async function reveal(target) {
  for (const menu of await target.locator("xpath=ancestor::details").all()) {
    if (!await menu.evaluate((element) => element.open)) await menu.locator(":scope > summary").click();
  }
}

async function select(page, selector, value) {
  const target = page.locator(selector);
  await reveal(target);
  await target.selectOption(value);
  await page.locator("#settingsMenu > summary").click();
}

async function importNetlist(page, name, source, config) {
  if (config) {
    await page.locator("#cellConfigInput").setInputFiles(file("cell-config.json", config));
    await page.locator("#statusBar").filter({ hasText: /Imported Cell Config cell-config.json/ }).waitFor();
  }
  await page.locator("#fileInput").setInputFiles(file(name, source));
}

async function expectMux(canvas, instance, net, side) {
  const mux = canvas.locator(`[data-node-id="cell:${instance}"]`);
  const shape = side === "top" ? "polygon" : "rect";
  await mux.locator(`${shape}.node-shape`).waitFor();
  await canvas.locator(`.edge[data-net="${net}"] .wire-hit-area`).first().waitFor({ state: "attached" });
  await canvas.page().waitForFunction(({ mount, instance, net, side }) => {
    const schematic = document.querySelector(mount);
    const mux = schematic.querySelector(`[data-node-id="cell:${instance}"]`);
    const pins = [...(mux?.querySelectorAll(`.pin-dot[data-pin-side="${side}"]`) || [])]
      .filter((pin) => /^(S|SEL)$/.test(pin.getAttribute("data-pin")))
      .map((pin) => [Number(pin.getAttribute("cx")), Number(pin.getAttribute("cy"))]);
    return [...schematic.querySelectorAll(`.edge[data-net="${net}"] .wire-hit-area`)].some((path) => {
      const length = path.getTotalLength();
      if (length <= 0.1) return false;
      return [0, length].some((end) => {
        const point = path.getPointAtLength(end);
        const adjacent = path.getPointAtLength(end === 0 ? 0.1 : length - 0.1);
        const touchesPin = pins.some(([x, y]) => Math.abs(x - point.x) < 0.11 && Math.abs(y - point.y) < 0.11);
        const approachesSide = side === "top"
          ? Math.abs(adjacent.x - point.x) < 0.01 && adjacent.y < point.y - 0.05
          : Math.abs(adjacent.y - point.y) < 0.01 && adjacent.x < point.x - 0.05;
        return touchesPin && approachesSide;
      });
    });
  }, { mount: `#${await canvas.getAttribute("id")}`, instance, net, side });
  return mux;
}

async function screenshot(page, fileName) {
  if (!screenshotDir) return;
  const navigator = page.locator("#toggleNavigatorButton");
  if (await navigator.getAttribute("aria-expanded") === "true") await navigator.click();
  await page.locator("#fitButton").click();
  await page.mouse.move(8, 8);
  await page.screenshot({ path: join(screenshotDir, `${fileName}.png`), animations: "disabled" });
}

async function download(page, selector) {
  const button = page.locator(selector);
  await reveal(button);
  const [artifact] = await Promise.all([page.waitForEvent("download"), button.click()]);
  return readFile(await artifact.path(), "utf8");
}

async function checkFailureAndCancellation(page, canvas) {
  await page.evaluate(() => {
    const Elk = window.ELK;
    window.symbolLayoutInjection = { next: "delay", release: null };
    window.ELK = class TestElk extends Elk {
      async layout(...args) {
        const injection = window.symbolLayoutInjection;
        if (injection.next === "pass") return super.layout(...args);
        if (injection.next === "delay") {
          injection.next = "pass";
          await new Promise((resolve) => { injection.release = resolve; });
        }
        throw Object.assign(new Error("Injected symbol layout failure", { cause: new Error("Original ELK error") }),
          { code: "TEST_SYMBOL_LAYOUT_FAILURE" });
      }
    };
  });

  await select(page, "#gateSymbolModeSelect", "conventional");
  await page.waitForFunction(() => typeof window.symbolLayoutInjection.release === "function");
  await expectMux(canvas, "gate_mux", "sel", "left");
  await select(page, "#gateSymbolModeSelect", "rectangle");
  await page.evaluate(() => {
    window.symbolLayoutInjection.release();
    window.symbolLayoutInjection.next = "fail";
  });

  await select(page, "#gateSymbolModeSelect", "conventional");
  await page.locator("#statusBar").filter({ hasText: "Layout failed: Injected symbol layout failure" }).waitFor();
  assert.equal(await page.locator("#gateSymbolModeSelect").inputValue(), "rectangle");
  await expectMux(canvas, "gate_mux", "sel", "left");
  if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") {
    await page.locator("#toggleProcessLogButton").click();
  }
  const row = page.locator("#processLogList li.level-error").filter({ hasText: "Injected symbol layout failure" });
  assert.equal(await row.count(), 1, "the cancelled attempt leaves no failure record");
  await row.locator("summary").click();
  const details = JSON.parse(await row.locator("details[open] pre").innerText());
  assert.equal(details.code, "layout.provider-failed");
  assert.equal(details.operation, "layout.provider");
  assert.equal(details.view, "single");
  assert.equal(details.provider, "elk-layered");
  assert.equal(details.setting, "gateSymbolMode");
  assert.ok(details.documentId);
  assert.ok(details.jobId);
  assert.ok(Number.isInteger(details.requestId));
  assert.equal(details.error.code, "TEST_SYMBOL_LAYOUT_FAILURE");
  assert.equal(details.error.cause.message, "Original ELK error");
  assert.match(details.error.stack, /TestElk.layout/);
  const log = (await download(page, "#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(log.filter((entry) => entry.details?.error?.code === "TEST_SYMBOL_LAYOUT_FAILURE")
    .map((entry) => entry.details), [details]);
  if (screenshotDir) {
    await writeFile(join(screenshotDir, "symbol-layout-failure.jsonl"), `${JSON.stringify(log.find((entry) =>
      entry.details?.error?.code === "TEST_SYMBOL_LAYOUT_FAILURE"))}\n`);
    await page.screenshot({ path: join(screenshotDir, "symbol-layout-failure.png") });
  }

  await page.evaluate(() => { window.symbolLayoutInjection = { next: "delay", release: null }; });
  await select(page, "#gateSymbolModeSelect", "conventional");
  await page.waitForFunction(() => typeof window.symbolLayoutInjection.release === "function");
  await importNetlist(page, "replacement.v", "module replacement(input a, output y); assign y = a; endmodule");
  await page.locator("#workspaceTitle").filter({ hasText: "replacement" }).waitFor();
  await canvas.locator('[data-node-id="cell:gate_mux"]').waitFor({ state: "detached" });
  await canvas.locator('[data-node-id="output:y"]').waitFor();
  await page.evaluate(() => window.symbolLayoutInjection.release());
  assert.equal(await canvas.locator('[data-node-id="cell:gate_mux"]').count(), 0);
  assert.equal(await page.locator("#gateSymbolModeSelect").inputValue(), "rectangle");
  assert.equal(await row.count(), 1, "a late rejection belongs to the superseded document");
}

await runBrowserTest(async ({ browser, url }) => {
  async function open() {
    const page = await browser.newPage({ viewport: { width: 1800, height: 1000 }, deviceScaleFactor: 1, acceptDownloads: true });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(debugEditingUrl(url));
    const canvas = page.locator("#schematicMount");
    await canvas.locator("svg").waitFor();
    return { page, canvas, errors };
  }

  if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
  const vector = await open();
  await importNetlist(vector.page, "01_vector_mux.v", vectorMuxSource, vectorMuxConfig);
  await select(vector.page, "#gateSymbolModeSelect", "rectangle");
  for (const [mode, name] of [["rectangle", "rectangles"], ["conventional", "conventional"]]) {
    if (mode === "conventional") {
      await select(vector.page, "#gateSymbolModeSelect", mode);
      await vector.page.locator("#statusBar").filter({ hasText: "Gate symbols: conventional" }).waitFor();
    }
    await expectMux(vector.canvas, "u5", "w13", "top");
    await expectMux(vector.canvas, "u3", "w11", "top");
    assert.ok((await vector.canvas.locator(".wire-label").allTextContents()).includes("w12[1:0]"));
    const mux = vector.canvas.locator('[data-node-id="cell:u5"]');
    await mux.locator(".node-shape").click();
    const inspector = vector.page.locator("#inspectorPanel");
    assert.match(await inspector.innerText(), /w12\[1\]/);
    assert.match(await inspector.innerText(), /w12\[0\]/);
    await screenshot(vector.page, `u5-${name}`);
  }
  await select(vector.page, "#netlistConnectionModeSelect", "bits");
  await vector.canvas.locator('[data-node-id="cell:u5"] [data-pin="Y{0}"]').waitFor();
  await expectMux(vector.canvas, "u5", "w13", "top");
  await expectMux(vector.canvas, "u3", "w11", "top");
  assert.deepEqual(vector.errors, []);
  await vector.page.close();

  const scalar = await open();
  await importNetlist(scalar.page, "rtl_scalar_gates.v", `module rtl_scalar_gates(input a,b,output y_and,y_or,y_xor);
    assign y_and=a&b; assign y_or=a|b; assign y_xor=a^b; endmodule`);
  await select(scalar.page, "#gateSymbolModeSelect", "rectangle");
  for (const mode of ["rectangle", "conventional"]) {
    if (mode === "conventional") await select(scalar.page, "#gateSymbolModeSelect", mode);
    for (const family of ["AND", "OR", "XOR"]) {
      const operator = scalar.canvas.locator(`[data-operator-family="${family}"]`);
      await operator.locator(`${mode === "rectangle" ? "rect" : "path"}.node-shape`).waitFor();
      assert.equal(await operator.getAttribute("data-symbol-shape"), mode === "rectangle" ? "rectangle" : "gate");
    }
  }
  assert.deepEqual(scalar.errors, []);
  await scalar.page.close();

  for (const provider of [DEFAULT_LAYOUT_PROVIDER_ID, "elk-layered"]) {
    const { page, canvas, errors } = await open();
    const peer = gateMuxSource.replace("module top", "module peer");
    await importNetlist(page, "ordinary_gate_mux.v", `${gateMuxSource}\n${peer}`, gateMuxConfig);
    assert.equal(await page.locator("#gateSymbolModeSelect").inputValue(), "conventional");
    await expectMux(canvas, "gate_mux", "sel", "top");
    await select(page, "#gateSymbolModeSelect", "rectangle");
    const mux = await expectMux(canvas, "gate_mux", "sel", "left");
    assert.match(await mux.textContent(), /MUX/);
    if (provider === "elk-layered") {
      await select(page, "#layoutProviderSelect", provider);
      await page.locator("#statusBar").filter({ hasText: /Ready.*ELK/i }).waitFor();
    } else await screenshot(page, "ordinary-mux-rectangles");
    await select(page, "#gateSymbolModeSelect", "conventional");
    await expectMux(canvas, "gate_mux", "sel", "top");
    assert.equal(await page.locator("#layoutProviderSelect").inputValue(), provider);
    if (provider === DEFAULT_LAYOUT_PROVIDER_ID) await screenshot(page, "ordinary-mux-conventional");
    await page.locator("#moduleBackButton").click();
    await expectMux(canvas, "gate_mux", "sel", "left");
    await page.locator("#moduleForwardButton").click();
    await expectMux(canvas, "gate_mux", "sel", "top");
    const svg = await download(page, "#exportSvgButton");
    const onscreen = await canvas.locator('.edge[data-net="sel"] .wire-hit-area').first().getAttribute("d");
    assert.ok(svg.includes(`d="${onscreen}"`), "export uses the visible select route");
    assert.match(svg, /<polygon[^>]*node-shape/);
    if (screenshotDir) await writeFile(join(screenshotDir, `ordinary-mux-${provider}.svg`), svg);
    if (await page.locator("#fileMenu").evaluate((element) => element.open)) await page.locator("#fileMenu > summary").click();
    const golden = await download(page, "#saveGoldenButton");
    if (await page.locator("#fileMenu").evaluate((element) => element.open)) await page.locator("#fileMenu > summary").click();

    await page.locator("#adjustLayoutButton").click();
    const shape = mux.locator("polygon.node-shape");
    const box = await shape.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 38, box.y + box.height / 2 + 22, { steps: 4 });
    await page.mouse.up();
    await expectMux(canvas, "gate_mux", "sel", "top");
    await page.locator("#adjustLayoutButton").click();
    const reset = page.locator("#resetLayoutButton");
    await reveal(reset);
    await reset.click();
    if (await page.locator("#settingsMenu").evaluate((element) => element.open)) await page.locator("#settingsMenu > summary").click();
    await expectMux(canvas, "gate_mux", "sel", "top");

    await mux.locator(".node-shape").click();
    await page.locator("#addFocusedRootButton").click();
    await page.locator("#workspaceMode").filter({ hasText: "Focused" }).waitFor();
    await select(page, "#gateSymbolModeSelect", "rectangle");
    await expectMux(canvas, "gate_mux", "sel", "left");
    await select(page, "#gateSymbolModeSelect", "conventional");
    await expectMux(canvas, "gate_mux", "sel", "top");
    await page.locator("#wholeViewButton").click();
    await page.locator("#workspaceMode").filter({ hasText: "Whole" }).waitFor();
    await expectMux(canvas, "gate_mux", "sel", "top");

    await page.locator("#compareButton").click();
    const left = page.locator("#leftSchematicMount"), right = page.locator("#rightSchematicMount");
    await left.locator('[data-node-id="cell:gate_mux"]').waitFor();
    await right.locator('[data-node-id="cell:gate_mux"]').waitFor();
    for (const [mode, side] of [["rectangle", "left"], ["conventional", "top"]]) {
      await select(page, "#gateSymbolModeSelect", mode);
      await expectMux(left, "gate_mux", "sel", side);
      await expectMux(right, "gate_mux", "sel", side);
    }
    await page.locator("#compareButton").click();
    await expectMux(canvas, "gate_mux", "sel", "top");
    await page.reload();
    await expectMux(canvas, "gate_mux", "sel", "top");
    await select(page, "#gateSymbolModeSelect", "rectangle");
    await expectMux(canvas, "gate_mux", "sel", "left");
    if (provider === "elk-layered") {
      const failure = await open();
      await importNetlist(failure.page, "ordinary_gate_mux.v", gateMuxSource, gateMuxConfig);
      await select(failure.page, "#gateSymbolModeSelect", "rectangle");
      await expectMux(failure.canvas, "gate_mux", "sel", "left");
      await select(failure.page, "#layoutProviderSelect", "elk-layered");
      await failure.page.locator("#statusBar").filter({ hasText: /Ready.*ELK/i }).waitFor();
      await checkFailureAndCancellation(failure.page, failure.canvas);
      assert.deepEqual(failure.errors, []);
      await failure.page.close();
    }
    await page.locator("#goldenInput").setInputFiles(file("conventional-golden.json", golden));
    await page.locator("#statusBar").filter({ hasText: "Loaded Golden" }).waitFor();
    await expectMux(canvas, "gate_mux", "sel", "top");
    assert.deepEqual(errors, []);
    await page.close();
  }

  const arithmetic = await open();
  await importNetlist(arithmetic.page, "rtl_add32.v", arithmeticSource);
  await select(arithmetic.page, "#gateSymbolModeSelect", "rectangle");
  const add = arithmetic.canvas.locator('[data-operator-family="ADD"]');
  for (const [mode, name] of [["rectangle", "rectangles"], ["conventional", "conventional"]]) {
    if (mode === "conventional") {
      await select(arithmetic.page, "#gateSymbolModeSelect", mode);
      await arithmetic.page.locator("#statusBar").filter({ hasText: "Gate symbols: conventional" }).waitFor();
    }
    await add.locator("circle.node-shape").waitFor();
    assert.equal(await add.locator(".operator-notation").textContent(), "+");
    for (const net of ["a", "b", "y"]) {
      const wire = arithmetic.canvas.locator(`.edge[data-net="${net}"][data-bus-width="32"]`);
      await wire.first().waitFor({ state: "attached" });
      assert.ok((await wire.locator(".wire-label").allTextContents()).includes(`${net}[31:0]`));
    }
    await screenshot(arithmetic.page, `add32-${name}`);
  }
  const manualTitle = "CUSTOM_ARITHMETIC_STAGE";
  await add.locator(".node-shape").click();
  await arithmetic.page.locator("#adjustLayoutButton").click();
  await arithmetic.page.locator('[data-inspector-tab="adjust"]').click();
  await arithmetic.page.locator('[data-node-property="title"]').fill(manualTitle);
  await arithmetic.page.locator('[data-node-property="title"]').press("Tab");
  await add.locator("rect.node-shape").waitFor();
  assert.equal(await add.locator(".gate-kind").textContent(), manualTitle);
  assert.ok(Number(await add.locator(".node-shape").getAttribute("width")) > 180);
  assert.equal(await add.locator(":scope > title").count(), 1);
  assert.match(await add.locator(":scope > title").first().textContent(), /CUSTOM_ARITHMETIC_STAGE/);
  const titledSvg = await download(arithmetic.page, "#exportSvgButton");
  assert.match(titledSvg, /<title>[^<]*CUSTOM_ARITHMETIC_STAGE/);
  assert.match(titledSvg, />CUSTOM_ARITHMETIC_STAGE<\/text>/);
  if (await arithmetic.page.locator("#fileMenu").evaluate((element) => element.open)) {
    await arithmetic.page.locator("#fileMenu > summary").click();
  }
  await arithmetic.page.locator('[data-node-property="title"]').fill("");
  await arithmetic.page.locator('[data-node-property="title"]').press("Tab");
  await add.locator("circle.node-shape").waitFor();
  const manualLabel = "CUSTOM_VECTOR_STAGE";
  await arithmetic.page.locator('[data-node-property="label"]').fill(manualLabel);
  await arithmetic.page.locator('[data-node-property="label"]').press("Tab");
  await add.locator("rect.node-shape").waitFor();
  assert.equal(await add.locator(".node-label").textContent(), manualLabel);
  const manualSubtitle = "CUSTOM_SOURCE_TYPE";
  await arithmetic.page.locator('[data-node-property="subtitle"]').fill(manualSubtitle);
  await arithmetic.page.locator('[data-node-property="subtitle"]').press("Tab");
  await arithmetic.page.waitForFunction(() => document.querySelector('#schematicMount [data-operator-family="ADD"]')
    ?.getAttribute("aria-label")?.includes("CUSTOM_SOURCE_TYPE"));
  assert.match(await add.getAttribute("aria-label"), /CUSTOM_SOURCE_TYPE/);
  assert.match(await add.locator(":scope > title").first().textContent(), /CUSTOM_SOURCE_TYPE/);
  await select(arithmetic.page, "#gateSymbolModeSelect", "rectangle");
  await add.locator("rect.node-shape").waitFor();
  assert.equal(await add.locator(".node-label").textContent(), manualLabel);
  assert.deepEqual(arithmetic.errors, []);
  await arithmetic.page.close();

  const logic = await open();
  await importNetlist(logic.page, "03_shift_compare.v", await fixture("03_shift_compare.v"));
  await select(logic.page, "#gateSymbolModeSelect", "rectangle");
  const notations = new Map([["SHL", "<<"], ["SHR", ">>"], ["AND", "&"], ["XOR", "^"], ["OR", "|"]]);
  for (const [mode, name] of [["rectangle", "rectangles"], ["conventional", "conventional"]]) {
    if (mode === "conventional") {
      await select(logic.page, "#gateSymbolModeSelect", mode);
      await logic.page.locator("#statusBar").filter({ hasText: "Gate symbols: conventional" }).waitFor();
    }
    for (const [family, notation] of notations) {
      const operator = logic.canvas.locator(`[data-operator-family="${family}"]`);
      await operator.locator("circle.node-shape").waitFor();
      assert.equal(await operator.locator(".operator-notation").textContent(), notation);
      assert.deepEqual(await operator.locator('.pin-dot[data-pin-side="left"]').evaluateAll(
        terminals => terminals.map(({ dataset }) => dataset.pin).sort()
      ), ["A", "B"]);
    }
    assert.ok(await logic.canvas.locator('.edge[data-net="sh"][data-bus-width="4"]').count());
    await screenshot(logic.page, `shift-bitwise-${name}`);
  }
  assert.deepEqual(logic.errors, []);
  await logic.page.close();

  const selectors = await open();
  await importNetlist(selectors.page, "p8_selectors.v", await fixture("p8_selectors.v"), await fixture("p8_selector_cell_config.json"));
  await select(selectors.page, "#gateSymbolModeSelect", "rectangle");
  const vectorSelect = selectors.canvas.locator('[data-node-id="cell:vector_select"]');
  const pinSelect = selectors.canvas.locator('[data-node-id="cell:pin_select"]');
  for (const [mode, name] of [["rectangle", "rectangles"], ["conventional", "conventional"]]) {
    if (mode === "conventional") {
      await select(selectors.page, "#gateSymbolModeSelect", mode);
      await selectors.page.locator("#statusBar").filter({ hasText: "Gate symbols: conventional" }).waitFor();
    }
    await vectorSelect.locator("polygon.node-shape").waitFor();
    await pinSelect.locator("polygon.node-shape").waitFor();
    assert.deepEqual(await vectorSelect.locator('[data-pin-side="top"]').evaluateAll((pins) => pins.map(pin => pin.dataset.pin)), ["SEL"]);
    assert.deepEqual(await pinSelect.locator('[data-pin-side="top"]').evaluateAll((pins) => pins.map(pin => pin.dataset.pin)), ["S0", "S1"]);
    assert.ok(await selectors.canvas.locator('.edge[data-net="sel"][data-bus-width="4"]').count());
    await screenshot(selectors.page, `selectors-${name}`);
  }
  assert.deepEqual(selectors.errors, []);
  await selectors.page.close();

  const boundary = await open();
  await importNetlist(boundary.page, "symbol_classification.v", boundarySource, gateMuxConfig);
  await select(boundary.page, "#gateSymbolModeSelect", "rectangle");
  const brokenMux = boundary.canvas.locator('[data-node-id="cell:broken_mux"]');
  const hierarchy = boundary.canvas.locator('[data-node-id="cell:hierarchy"]');
  const ordinaryAnd = boundary.canvas.locator('[data-node-id="cell:and_gate"]');
  for (const [mode, name] of [["rectangle", "rectangles"], ["conventional", "conventional"]]) {
    if (mode === "conventional") {
      await select(boundary.page, "#gateSymbolModeSelect", mode);
      await boundary.page.locator("#statusBar").filter({ hasText: "Gate symbols: conventional" }).waitFor();
    }
    await ordinaryAnd.locator(`${mode === "rectangle" ? "rect" : "path"}.node-shape`).waitFor();
    await brokenMux.locator("rect.node-shape").waitFor();
    assert.match(await brokenMux.textContent(), /OP_MUX/);
    assert.equal(await brokenMux.getAttribute("data-operator-status"), "mismatch");
    await hierarchy.locator("rect.node-shape").waitFor();
    assert.equal(await hierarchy.getAttribute("data-operator-family"), null);
    await screenshot(boundary.page, `classification-${name}`);
  }
  await hierarchy.locator(".node-shape").dblclick();
  await boundary.canvas.locator('[data-operator-family="MUX"] polygon.node-shape').waitFor();
  assert.deepEqual(boundary.errors, []);
  await boundary.page.close();
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });

console.log("P8 symbol, physical pin and select routing, scoped history, session and SVG browser checks passed.");
