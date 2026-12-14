import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = ["top", "peer"].map(name => `module ${name}(input [7:0] a,b,c,input s,output [7:0] y);
  wire [7:0] sum;
  assign sum=(a+b)*c;
  assign y=s ? sum : b;
endmodule`).join("\n");
const joinSource = ["top", "peer"].map(name => `module ${name}(input [3:0] a,b,output [7:0] y);
  assign y[7:4]=a+b;
  assign y[3:0]=a*b;
endmodule`).join("\n");

async function select(page, selector, value) {
  const control = page.locator(selector);
  for (const menu of await control.locator("xpath=ancestor::details").all()) {
    if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
  }
  await control.selectOption(value);
  if (await page.locator("#settingsMenu").evaluate(element => element.open)) await page.locator("#settingsMenu > summary").click();
}

async function readAttributes(inspector) {
  await inspector.locator('[data-inspector-tab="attributes"]').click();
  const attributes = inspector.locator("[data-object-attributes]");
  await attributes.waitFor();
  return attributes.innerText();
}

await runBrowserTest(async ({ browser, url }) => {
  for (const compare of [false, true]) {
    // Keep both fitted Compare panes above the threshold for displaying wire labels.
    const page = await browser.newPage({ viewport: { width: 2520, height: 1550 }, acceptDownloads: true });
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/src/domains/netlist/operator_symbol_primitives.js", async route => {
      const response = await route.fetch();
      const body = (await response.text()).replace("export function createOperatorSymbolPrimitives(", "function buildSymbol(");
      await route.fulfill({ response, body: body + `
        export function createOperatorSymbolPrimitives(options) {
          if (globalThis.failExpressionSymbols && options.node?.operatorInfo?.origin === "expression") {
            globalThis.expressionSymbolError ||= Object.assign(new Error("Injected expression symbol failure", {
              cause: new Error("Original expression presentation error")
            }), { code: "TEST_EXPRESSION_SYMBOL_FAILURE" });
            throw globalThis.expressionSymbolError;
          }
          return buildSymbol(options);
        }
      ` });
    });
    await page.goto(url);
    await page.locator("#fileInput").setInputFiles({ name: "expression_labels.v", mimeType: "text/plain", buffer: Buffer.from(source) });
    await page.locator('#schematicMount [data-operator-family="MUX"]').waitFor();
    if (compare) {
      await page.locator("#compareButton").click();
      await page.locator("#statusBar").filter({ hasText: "Compare ready" }).waitFor();
    }
    const mounts = (compare ? ["leftSchematicMount", "rightSchematicMount"] : ["schematicMount"])
      .map(id => page.locator("#" + id));
    const inspector = page.locator("#inspectorPanel");
    let anonymousName;
    for (const mount of mounts) {
      const anonymous = mount.locator(".wire-label").filter({ hasText: /^n[a-z0-9]+\[/ }).first();
      await anonymous.waitFor();
      const label = await anonymous.textContent(), name = label.replace(/\[.*$/, "");
      anonymousName ||= name;
      assert.equal(name, anonymousName);
      assert.match(label, /^n[a-z0-9]+\[7:0\]$/);
      assert.ok(await mount.locator(".wire-label").filter({ hasText: /^sum\[7:0\]$/ }).count());
      assert.ok(await mount.locator(".wire-label").filter({ hasText: /^y\[7:0\]$/ }).count());
      assert.equal(await mount.locator("[data-operator-family] .node-label").count(), 0);
      assert.deepEqual((await mount.locator("[data-operator-family] .gate-kind").allTextContents()).sort(), ["+", "?:", "×"].sort());
      await anonymous.click();
      await inspector.locator("[data-selection-label]").filter({ hasText: new RegExp("^" + name + "(?:\\[7:0\\])?$") }).waitFor();
      const overview = await readAttributes(inspector);
      assert.match(overview, /Expression\s*a \+ b/);
      assert.doesNotMatch(overview, /Assignment expression/);
      const evidence = inspector.locator("[data-inspector-inference-details]");
      await evidence.locator("summary").click();
      await evidence.locator("dl").waitFor();
      assert.match(await evidence.innerText(), /Assignment expression\s*\(a\+b\)\*c/);
      await mount.locator('[data-operator-family="ADD"] .node-shape').first().click();
      assert.match(await readAttributes(inspector), /Expression\s*a \+ b/);
    }
    for (const showAliases of [true, false]) {
      const control = page.locator("#showAliasesInput");
      for (const menu of await control.locator("xpath=ancestor::details").all()) {
        if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
      }
      await control.setChecked(showAliases);
      if (await page.locator("#settingsMenu").evaluate(element => element.open)) await page.locator("#settingsMenu > summary").click();
      for (const mount of mounts) {
        await page.waitForFunction(({ id, shown }) => Boolean(document.querySelector(`#${id} .node[data-kind="assign"]`)) === shown,
          { id: await mount.getAttribute("id"), shown: showAliases });
        await page.locator("#fitButton").click();
        await mount.locator(".wire-label").filter({ hasText: /^y\[7:0\]$/ }).first().click();
        assert.match(await readAttributes(inspector), /s \? sum : b/);
      }
    }
    await select(page, "#gateSymbolModeSelect", "conventional");
    for (const mount of mounts) await mount.locator('[data-operator-family="MUX"] polygon.node-shape').waitFor();
    await select(page, "#netlistConnectionModeSelect", "bits");
    for (const mount of mounts) {
      await mount.locator(".wire-label").filter({ hasText: new RegExp("^" + anonymousName + "\\[\\d+\\]$") }).first().waitFor();
    }
    await select(page, "#netlistConnectionModeSelect", "bus");
    for (const mount of mounts) await mount.locator(".wire-label").filter({ hasText: anonymousName + "[7:0]" }).first().waitFor();
    if (!compare) {
      const downloaded = page.waitForEvent("download");
      await page.locator("#exportSvgButton").evaluate(element => element.click());
      const svg = await readFile(await (await downloaded).path(), "utf8");
      assert.ok(svg.includes(anonymousName + "[7:0]"));
      assert.match(svg, /sum\[7:0\]/);
      assert.match(svg, /y\[7:0\]/);
    }

    const oldMode = await page.locator("#gateSymbolModeSelect").inputValue();
    await page.evaluate(() => { globalThis.failExpressionSymbols = true; });
    await select(page, "#gateSymbolModeSelect", oldMode === "rectangle" ? "conventional" : "rectangle");
    if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
    const failure = page.locator("#processLogList li.level-error").filter({ hasText: "Injected expression symbol failure" });
    await failure.waitFor();
    assert.equal(await failure.count(), 1);
    await failure.locator("summary").click();
    const details = JSON.parse(await failure.locator("pre").textContent());
    assert.equal(details.operation, "render.mount");
    assert.equal(details.code, "render.mount-failed");
    assert.equal(details.view, compare ? "compare" : "single");
    assert.equal(details.outcome, "retained-workspace");
    assert.ok(details.documentId && Number.isInteger(details.requestId));
    assert.equal(details.error.code, "TEST_EXPRESSION_SYMBOL_FAILURE");
    assert.equal(details.error.cause.message, "Original expression presentation error");
    assert.match(details.error.stack, /createOperatorSymbolPrimitives/);
    const downloaded = page.waitForEvent("download");
    await page.locator("#exportProcessLogButton").click();
    const log = (await readFile(await (await downloaded).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
    assert.deepEqual(log.find(entry => entry.details?.error?.code === "TEST_EXPRESSION_SYMBOL_FAILURE")?.details, details);
    assert.equal(await page.locator("#gateSymbolModeSelect").inputValue(), oldMode);
    for (const mount of mounts) assert.ok(await mount.locator(".wire-label").filter({ hasText: anonymousName + "[7:0]" }).count());
    await page.locator("#closeProcessLogButton").click();
    await page.evaluate(() => { globalThis.failExpressionSymbols = false; });
    await select(page, "#gateSymbolModeSelect", oldMode === "rectangle" ? "conventional" : "rectangle");
    for (const mount of mounts) await mount.locator('[data-operator-family="MUX"] rect.node-shape').waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  }

  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  page.setDefaultTimeout(15000);
  await page.goto(url);
  await page.locator("#fileInput").setInputFiles({ name: "expression_join.v", mimeType: "text/plain", buffer: Buffer.from(joinSource) });
  await page.locator('#schematicMount [data-operator-family="ADD"]').waitFor();
  for (const mount of ["#schematicMount", "#rightSchematicMount"]) {
    if (mount === "#rightSchematicMount") {
      await page.locator("#compareButton").click();
      await page.locator("#statusBar").filter({ hasText: "Compare ready" }).waitFor();
    }
    const trunk = page.locator(`${mount} [data-net^="bus-join:"] .wire-hit-area`);
    await trunk.first().waitFor({ state: "attached" });
    const point = await trunk.evaluateAll(paths => {
      const path = paths.reduce((longest, candidate) => candidate.getTotalLength() > longest.getTotalLength() ? candidate : longest);
      const center = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM());
      return { x: center.x, y: center.y };
    });
    await page.mouse.click(point.x, point.y);
    const inspector = page.locator("#inspectorPanel");
    await inspector.locator("[data-selection-label]").filter({ hasText: /^y\[7:0\]$/ }).waitFor();
    assert.match(await readAttributes(inspector), /Expression drivers\s*2/);
    await inspector.locator('[data-inspector-tab="connections"]').click();
    const connections = inspector.locator('[data-inspection-list="connections"]');
    const drivers = connections.locator('[data-selection-target-kind="node"]');
    assert.ok(await drivers.filter({ hasText: /^y\[3:0\].*\.Y/ }).count());
    await drivers.filter({ hasText: /^y\[7:4\].*\.Y/ }).first().click();
    await inspector.locator("[data-selection-label]").filter({ hasText: /^y\[7:4\]$/ }).waitFor();
    assert.match(await readAttributes(inspector), /a \+ b/);
  }
  await page.close();
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });

console.log("Expression labels, source Inspector, Buses/Bits, Single/Compare, SVG and failure Log/JSONL passed.");
