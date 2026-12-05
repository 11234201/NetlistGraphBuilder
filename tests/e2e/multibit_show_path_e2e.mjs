import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const detailed = `module t(input [3:0] a,output [3:0] y);
  assign y[3]=a[3]; assign y[2]=a[2]; assign y[1]=a[1]; assign y[0]=a[0]; endmodule`;
const file = text => ({ name: "path.v", mimeType: "text/plain", buffer: Buffer.from(text) });

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/src/domains/netlist/show_path.js", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("export function netlistPathIndex(", "function originalNetlistPathIndex(");
    await route.fulfill({ response, body: body + `
      export function netlistPathIndex(graph) {
        const index = originalNetlistPathIndex(graph);
        return { ...index, resolveEndpoint(ref) {
          if (globalThis.failPathEndpoint) {
            globalThis.failPathEndpoint = false;
            throw Object.assign(new Error("injected path endpoint budget", { cause: new Error("range query budget") }), { code: "show-path.budget" });
          }
          return index.resolveEndpoint(ref);
        } };
      }` });
  });
  const canvas = page.locator("#schematicMount"), dialog = page.locator("#pathReportDialog");
  async function closeReport() {
    if (await dialog.isVisible()) await dialog.locator('[data-path-action="close-report"]').click();
  }
  async function clear() {
    await page.locator('#pathToolbar [data-path-action="clear"]').click();
    await page.locator("#pathToolbar").waitFor({ state: "hidden" });
    await page.locator("#statusBar").filter({ hasText: /^Ready/ }).waitFor();
  }
  async function apply() {
    await page.locator('#pathPanel [data-path-action="apply"]').click();
    await dialog.waitFor();
    return await page.locator("#pathReportBody .path-report-summary").innerText();
  }
  async function selectPort(name) {
    await page.locator("#searchInput").fill(name);
    const row = page.locator("#searchResults .search-result")
      .filter({ has: page.locator(".search-result-label", { hasText: new RegExp(`^${name}$`) }) })
      .filter({ has: page.locator(".search-result-kind", { hasText: /^port$/i }) });
    await row.locator("[data-search-index]").click();
    await page.locator("#searchResults").waitFor({ state: "hidden" });
  }
  async function addSelected(role) { await page.locator(`#pathSelection [data-path-selection="${role}"]`).click(); }
  async function clickWire(net) {
    const paths = canvas.locator(`.edge[data-net=${JSON.stringify(net)}] .wire-hit-area`);
    await paths.first().waitFor({ state: "attached" });
    const point = await paths.evaluateAll((elements, name) => {
      for (const path of elements) for (const fraction of [0.5, 0.35, 0.65, 0.2, 0.8]) {
        const { x, y } = path.getPointAtLength(path.getTotalLength() * fraction).matrixTransform(path.getScreenCTM());
        if (document.elementFromPoint(x, y)?.closest("[data-edge-id]")?.dataset.net === name) return { x, y };
      }
      return null;
    }, net);
    assert.ok(point, `${net} has a visible wire hit area`);
    await page.mouse.click(point.x, point.y);
  }
  try {
    await page.goto(url);
    await page.locator("#fileInput").setInputFiles(file(detailed));
    await canvas.locator('[data-node-id^="bus-port:"]').first().waitFor();
    await selectPort("a");
    await addSelected("starts");
    assert.match(await page.locator("#pathDraft").innerText(), /Starts \(1\)\s+a/);
    assert.match(await apply(), /Complete/i);
    assert.equal(await canvas.locator('[data-kind="output"]').count(), 1, "all four output bits remain combined");
    assert.match(await page.locator("#pathReportBody").innerText(), /Starts \(4\)/);
    await closeReport();

    await page.reload();
    await canvas.locator('[data-node-id^="bus-port:"]').first().waitFor();
    await page.locator("#showPathButton").click();
    await dialog.waitFor();
    assert.match(await page.locator("#pathReportBody").innerText(), /Starts \(4\)/);
    await closeReport();
    await clear();
    await clickWire("y");
    await addSelected("starts");
    assert.match(await page.locator("#pathDraft").innerText(), /y\[3:0\]/);
    assert.match(await apply(), /Complete/i);
    await closeReport();

    await clear();
    await selectPort("a");
    const before = await canvas.locator("svg").innerHTML();
    await page.evaluate(() => { globalThis.failPathEndpoint = true; });
    await addSelected("starts");
    assert.match(await page.locator("#pathMessage").innerText(), /injected path endpoint budget/);
    assert.equal(await canvas.locator("svg").innerHTML(), before);
    const waiting = page.waitForEvent("download");
    await page.locator("#exportProcessLogButton").evaluate(element => element.click());
    const entries = (await readFile(await (await waiting).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
    const warnings = entries.filter(entry => entry.details?.code === "show-path.budget" && entry.details.moduleName === "t");
    assert.equal(warnings.length, 1);
    const entry = warnings[0];
    assert.equal(entry.details.operation, "show-path.add");
    assert.ok(entry.details.documentId && entry.details.sessionId);
    assert.equal(entry.details.retainedPreviousView, true);
    assert.match(entry.details.error.stack, /injected path endpoint budget/);
    assert.equal(entry.details.error.cause.message, "range query budget");
    if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") await page.locator("#toggleProcessLogButton").click();
    const row = page.locator(`#processLogList li[data-log-sequence="${entry.sequence}"]`);
    await row.locator("summary").click();
    assert.deepEqual(JSON.parse(await row.locator("details[open] pre").innerText()), entry.details);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME });

console.log("Show Path retained whole-port and range selections, restored queries, and exported scoped endpoint-failure diagnostics.");
