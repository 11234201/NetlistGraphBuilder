import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const fixture = (name) => readFile(new URL(`../fixtures/multibit/${name}.v`, import.meta.url), "utf8");
const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });

async function clickWire(page, canvas, net) {
  const paths = canvas.locator(`.edge[data-net=${JSON.stringify(net)}] .wire-hit-area`);
  await paths.first().waitFor({ state: "attached" });
  const point = await paths.evaluateAll((elements, name) => {
    const candidates = elements.map(path => ({ path, length: path.getTotalLength() })).sort((a, b) => b.length - a.length);
    for (const { path, length } of candidates) {
      const transform = path.getScreenCTM();
      for (const fraction of [0.5, 0.35, 0.65, 0.2, 0.8]) {
        const { x, y } = path.getPointAtLength(length * fraction).matrixTransform(transform);
        if (document.elementFromPoint(x, y)?.closest("[data-edge-id]")?.dataset.net === name) return { x, y };
      }
    }
    return null;
  }, net);
  assert.ok(point, `${net} has a visible wire hit area`);
  await page.mouse.click(point.x, point.y);
}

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
  const warningDetails = JSON.parse(await warning.locator("pre").textContent());
  assert.equal(warningDetails.operation, "cell.recognize");
  assert.ok(warningDetails.diagnostics.some(({ code, instance, span }) =>
    code === "operator-family-unknown" && instance === "u_unknown" && span?.line));
  downloaded = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const log = (await readFile(await (await downloaded).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  const report = log.find(({ details }) => details?.diagnostics?.some(({ code }) => code === "operator-family-unknown"));
  assert.deepEqual(report?.details, warningDetails);

  await page.locator("#closeProcessLogButton").click();
  await page.locator("#fileInput").setInputFiles(file("04_concat_replicate.v", await fixture("04_concat_replicate")));
  const sliceSplit = canvas.locator(".node.bus-adapter.split");
  const concatJoin = canvas.locator('.node.bus-adapter.join[data-bus-width="13"]');
  const repeatJoin = canvas.locator('.node.bus-adapter.join[data-bus-width="24"]');
  await repeatJoin.waitFor();
  await sliceSplit.waitFor();
  const navigator = page.locator("#toggleNavigatorButton");
  if (await navigator.getAttribute("aria-expanded") === "true") await navigator.click();
  await page.locator("#fitButton").click();

  const tap = sliceSplit.locator("[data-tap-pin]");
  assert.equal(await tap.count(), 1, "only the source slice is a Split tap");
  assert.equal(await tap.getAttribute("data-tap-range"), "[7:4]");
  assert.equal(await tap.getAttribute("data-bus-tap-net"), "y_slice[3:0]");
  assert.equal(await sliceSplit.locator("[data-bus-common-net]").getAttribute("data-bus-common-net"), "a[7:0]");
  const copyRanges = ["[23:16]", "[15:8]", "[7:0]"];
  const copyNets = copyRanges.map(range => `y_rep${range}`);
  const repeatTaps = repeatJoin.locator("[data-tap-pin]");
  assert.equal(await repeatTaps.count(), copyRanges.length);
  assert.deepEqual(await repeatTaps.evaluateAll(taps => taps.map(tap => tap.dataset.busTapNet)), copyNets);
  const carrier = canvas.locator('.edge[data-net="a[7:0]"][data-bus-width="8"]');
  const carrierRoute = await carrier.first().getAttribute("data-wire-route-id");
  assert.ok(carrierRoute);
  assert.ok(await canvas.locator(`.edge[data-wire-route-id=${JSON.stringify(carrierRoute)}] .wire-junction`).count());
  for (const net of ["y_concat[12:5]", ...copyNets]) {
    const branch = canvas.locator(`.edge[data-net=${JSON.stringify(net)}][data-bus-width="8"]`);
    assert.equal(await branch.first().getAttribute("data-wire-route-id"), carrierRoute);
  }
  assert.notEqual(await canvas.locator('.edge[data-net="y_slice[3:0]"][data-bus-width="4"]').first()
    .getAttribute("data-wire-route-id"), carrierRoute);

  const mapping = kind => selection.locator(`[data-bus-mapping="${kind}"]`);
  const row = (kind, pin) => mapping(kind).locator(`[data-bus-mapping-pin=${JSON.stringify(pin)}]`);
  const clickAdapter = adapter => adapter.locator(".bus-adapter-hit").click({ position: { x: 2, y: 2 } });
  const connections = selection.locator('[data-inspection-list="connections"]');
  await canvas.locator('.wire-label[data-wire-hit-net="a[7:0]"]').click();
  await label.filter({ hasText: /^a\[7:0\]$/ }).waitFor();
  await connections.getByRole("row", { name: /driver.*a\[0\]/ }).waitFor();
  await clickAdapter(concatJoin);
  assert.match(await row("join", "out").innerText(), /y_concat/);
  assert.deepEqual(await row("join", "1").locator("td").allTextContents(), ["[12:5]", "y_concat[12:5]", "a [7:0]"]);
  await clickAdapter(sliceSplit);
  assert.deepEqual(await row("split", "in").locator("td").allTextContents(), ["[7:0]", "a[7:0]", "a [7:0]"]);
  assert.deepEqual(await row("split", "1").locator("td").allTextContents(), ["[7:4]", "y_slice[3:0]", "y_slice [3:0]"]);
  await tap.locator(".bus-adapter-junction").click();
  await label.filter({ hasText: /^y_slice\[3:0\]$/ }).waitFor();
  await connections.getByRole("row", { name: /driver.*a\[7\]/ }).waitFor();
  assert.match(await connections.innerText(), /a\[4\]/);
  assert.doesNotMatch(await connections.innerText(), /a\[3\]/);

  await clickWire(page, canvas, copyNets[1]);
  await label.filter({ hasText: /^y_rep\[15:8\]$/ }).waitFor();
  await connections.getByRole("row", { name: /driver.*a\[7\]/ }).waitFor();
  assert.match(await connections.innerText(), /a\[0\]/);
  assert.doesNotMatch(await connections.innerText(), /y_rep\[(?:16|7)\]/);
  assert.ok(await canvas.locator('.edge.is-selected[data-net="y_rep[15:8]"]').count());
  assert.equal(await canvas.locator('.edge.is-selected[data-net="y_rep[23:16]"]').count(), 0);

  const repeatTrunk = await repeatJoin.locator("[data-bus-common-net]").getAttribute("data-bus-common-net");
  assert.ok(repeatTrunk);
  await clickWire(page, canvas, repeatTrunk);
  await label.filter({ hasText: /^y_rep\[23:0\]$/ }).waitFor();
  await connections.getByRole("row", { name: /driver.*Join\.out/ }).waitFor();
  await connections.getByRole("row", { name: /load.*y_rep/ }).waitFor();
  assert.equal(await mapping("join").locator("tbody tr").count(), copyRanges.length + 1);
  for (const [index, bits] of copyRanges.entries()) {
    assert.deepEqual(await row("join", String(index + 1)).locator("td").allTextContents(), [bits, copyNets[index], "a [7:0]"]);
  }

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

console.log("Expression Inspector, Search, Compare, operator SVG, concat/replicate/slice routing and structured diagnostics passed.");
