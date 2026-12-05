import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const fixture = (name) => readFile(new URL(`../fixtures/multibit/${name}.v`, import.meta.url), "utf8");
const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(url);
  const canvas = page.locator("#schematicMount");
  const selection = page.locator("#inspectorPanel");
  const family = (mount, kind) => mount.locator(`[data-operator-family="${kind}"]`);
  const add = family(canvas, "ADD"), mux = family(canvas, "MUX");
  const arithmetic = await fixture("02_arith_expr");
  await page.locator("#fileInput").setInputFiles(file("arithmetic.v", `${arithmetic}\n${arithmetic.replace("module top", "module peer")}`));
  await add.waitFor();
  assert.equal(await canvas.locator("[data-operator-family]").count(), 4);
  assert.equal(await add.getAttribute("data-operator-status"), "verified");
  assert.match(await add.getAttribute("aria-label"), /self 34.*eval 35.*out 35/);
  const muxBefore = await mux.getAttribute("data-node-id");
  const markers = mux.locator(".pin-dot,.pin-bubble");
  const coordinates = (ports) => ports.map((port) => [port.getAttribute("cx"), port.getAttribute("cy")]);
  const before = await markers.evaluateAll(coordinates);
  assert.ok(before.length >= 4);

  async function reveal(locator) {
    for (const menu of await locator.locator("xpath=ancestor::details").all()) {
      if (!await menu.evaluate((element) => element.open)) await menu.locator(":scope > summary").click();
    }
  }
  const symbols = page.locator("#gateSymbolModeSelect");
  await reveal(symbols);
  await symbols.selectOption("conventional");
  await mux.locator("polygon.node-shape").waitFor();
  assert.equal(await mux.getAttribute("data-node-id"), muxBefore);
  assert.notDeepEqual(await markers.evaluateAll(coordinates), before);

  const search = page.locator("#searchInput");
  await search.fill("ADD");
  const result = page.locator("#searchResults .search-result-main").filter({ hasText: /expression/ }).first();
  await result.click();
  await add.locator("xpath=self::*[contains(@class,'is-selected')]").waitFor();
  const label = selection.locator("[data-selection-label]");
  assert.match(await label.textContent(), /w_add/);
  assert.match(await selection.locator("[data-object-attributes]").textContent(), /Verilog operator rule|explicit cast/i);
  assert.match(await selection.locator("[data-object-attributes]").textContent(), /self 34-bit.*evaluation 35-bit/);

  const save = page.locator("#exportSvgButton");
  await reveal(save);
  let downloaded = page.waitForEvent("download");
  await save.click();
  const svg = await readFile(await (await downloaded).path(), "utf8");
  assert.match(svg, /data-operator-family="MUX"/);
  assert.match(svg, /data-bus-width="68"/);

  await page.locator("#compareButton").evaluate((element) => element.click());
  const left = page.locator("#leftSchematicMount"), right = page.locator("#rightSchematicMount");
  await family(left, "ADD").waitFor();
  await family(right, "ADD").waitFor();
  await search.fill("MUX");
  await page.locator('#searchResults [data-search-side="right"] .search-result-main').filter({ hasText: /expression/ }).first().click();
  await family(right, "MUX").locator("xpath=self::*[contains(@class,'is-selected')]").waitFor();

  await page.locator("#fileInput").setInputFiles(file("unknown.v", await fixture("06_unknown_operator")));
  await family(canvas, "ADD").waitFor();
  await canvas.locator('[data-node-id="cell:u_unknown"]').waitFor();
  assert.equal(await canvas.locator('[data-node-id="cell:u_unknown"]').getAttribute("data-operator-family"), null);
  if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
  const warning = page.locator("#processLogList li").filter({ hasText: /cell definition\(s\) could not be verified/ }).last();
  await warning.locator("summary").click();
  assert.match(await warning.locator("pre").textContent(), /operator-family-unknown/);
  downloaded = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const log = (await readFile(await (await downloaded).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  const report = log.find(({ details }) => details?.diagnostics?.some(({ code }) => code === "operator-family-unknown"));
  assert.equal(report?.details.operation, "cell.recognize");
  assert.ok(report.details.diagnostics.some(({ instance, span }) => instance === "u_unknown" && span?.line));

  await page.locator("#closeProcessLogButton").click();
  await page.locator("#fileInput").setInputFiles(file("escaped-arithmetic.v", await fixture("10_attr_escape")));
  await family(canvas, "MUL").locator(".node-shape").click();
  await page.getByRole("tab", { name: "Attributes", exact: true }).click();
  const definition = selection.locator(".attributes-section").filter({
    has: page.getByRole("heading", { name: "Definition & inference", exact: true })
  });
  assert.deepEqual(await definition.locator(":scope > dl > dt").allTextContents(), ["Expression", "Target", "Type", "Source"]);
  assert.deepEqual(await definition.locator(":scope > dl > dd").allTextContents(), [
    "a[0:7] * b[7:0]", String.raw`\w[0] [7:0]`, "8-bit unsigned", "Line 12, column 26"
  ]);
  const evidence = definition.locator("[data-inspector-inference-details]");
  assert.equal(await evidence.evaluate(element => element.open), false);
  assert.equal(await evidence.locator("dl").isVisible(), false);
  await evidence.getByText("Inference details", { exact: true }).press("Enter");
  assert.equal(await evidence.locator("dl").isVisible(), true);
  assert.equal(await evidence.locator("dt").count(), 16);
  assert.match(await evidence.locator("dl").textContent(), /verilog\.integral-expression\.v1/);
  assert.match(await evidence.locator("dl").textContent(), /Pin Y.*Verilog operator rule/);

  await page.locator("#adjustLayoutButton").click();
  assert.equal(await evidence.evaluate(element => element.open), true, "Adjust refresh keeps the same object's details open");
  await reveal(symbols);
  const nextSymbolMode = await symbols.inputValue() === "rectangle" ? "conventional" : "rectangle";
  await symbols.selectOption(nextSymbolMode);
  await page.locator("#statusBar").filter({ hasText: `Gate symbols: ${nextSymbolMode}` }).waitFor();
  assert.equal(await evidence.evaluate(element => element.open), true, "symbol refresh keeps the same object's details open");
  await canvas.locator('.node[data-kind="input"]').first().locator(".node-shape").click();
  await evidence.waitFor({ state: "detached" });
  await family(canvas, "MUL").locator(".node-shape").click();
  assert.equal(await evidence.evaluate(element => element.open), false, "a new selection starts with collapsed inference details");
  assert.deepEqual(errors, []);
  await page.close();
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });

console.log("Expression Inspector, Search, Compare, operator SVG and structured diagnostics passed.");
