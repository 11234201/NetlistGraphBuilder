import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = (moduleName, slice) => `module ${moduleName}(input a,input [4095:0] b,output x,output [4095:0] y);
  assign {x,${slice ? "y[4095:1]" : "y"}}={a,${slice ? "b[4095:1]" : "b"}}; endmodule`;
const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const canvas = page.locator("#schematicMount");
  const edge = net => canvas.locator(`.edge[data-net=${JSON.stringify(net)}]`);
  const downloadLog = async () => {
    const waiting = page.waitForEvent("download");
    await page.locator("#exportProcessLogButton").evaluate(element => element.click());
    return (await readFile(await (await waiting).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  };
  const closeReport = async () => {
    const report = page.locator("#pathReportDialog");
    if (await report.isVisible()) await report.locator('[data-path-action="close-report"]').click();
  };
  const path = async (start, end) => {
    await page.locator("#showPathButton").click();
    for (const [term, action, kind] of [[start, "starts", "input"], [end, "ends", "output"]]) {
      await page.locator("#pathFind").fill(term);
      await page.locator("#pathCandidates .path-row").filter({ hasText: new RegExp(`· ${kind}`) })
        .first().locator(`[data-path-action="${action}"]`).click();
    }
    await page.locator('#pathPanel [data-path-action="apply"]').click();
    await page.locator("#pathReportBody .path-report-summary").waitFor();
    return (await page.locator("#pathReportBody .path-report-summary").innerText()).toLowerCase();
  };
  try {
    await page.goto(url);
    await canvas.locator('svg').waitFor();
    const aliases = page.locator("#showAliasesInput");
    for (const menu of await aliases.locator("xpath=ancestor::details").all()) {
      if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
    }
    if (!await aliases.isChecked()) {
      const initial = await canvas.locator("svg").elementHandle();
      await aliases.click();
      await page.waitForFunction(old => !old.isConnected, initial);
      await initial.dispose();
      assert.equal(await aliases.isChecked(), true);
    }
    await page.locator("#fileInput").setInputFiles(file("compact_lane.v", source("compact_lane", false)));
    for (const net of ["a", "x", "b", "y"]) await edge(net).first().waitFor();
    assert.match(await path("a", "x"), /^complete/);
    await closeReport();

    await page.locator("#fileInput").setInputFiles(file("partial_lane.v", source("partial_lane", true)));
    await canvas.locator('[data-node-id*="4095:1"]').first().waitFor();
    for (const net of ["a", "x"]) await edge(net).first().waitFor();
    assert.equal(await edge("b").count(), 0);
    assert.equal(await edge("y").count(), 0, "a wide partial slice must not acquire an invented display path");
    const exported = (await downloadLog()).filter(entry => entry.details?.code === "netlist.connections-partial" &&
      entry.details.moduleName === "partial_lane");
    assert.equal(exported.length, 1);
    const details = exported[0].details;
    assert.equal(details.operation, "netlist.connections.resolve");
    assert.ok(details.documentId && details.requestId);
    assert.ok(details.diagnostics.some(item => item.code === "vector-width-limit" && item.reason === "bit-detail-budget" && item.span?.line));
    if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") {
      await page.locator("#toggleProcessLogButton").click();
    }
    const row = page.locator("#processLogList li").filter({ hasText: exported[0].message }).last();
    await row.locator("summary").click();
    assert.deepEqual(JSON.parse(await row.locator("details[open] pre").innerText()), details);
    await page.locator("#closeProcessLogButton").click();
    assert.match(await path("a", "x"), /^complete/);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME });

console.log("Over-budget concatenation kept the scalar path, retained a partial wide boundary, and exported matching Process Log details.");
