import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = `module rtl(input a,output y);
  reg q;
  always @* begin for (integer i=0;i<4;i=i+1) q=a; end
  BUF u_survivor(.A(a),.Y(y));
endmodule`;

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(url);
  await page.locator("#fileInput").setInputFiles({ name: "rtl.v", mimeType: "text/plain", buffer: Buffer.from(source) });
  await page.locator('#schematicMount .node[data-node-id="cell:u_survivor"]').waitFor();
  if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
  const warning = page.locator("#processLogList li.level-warning").filter({ hasText: "RTL process warning" });
  assert.equal(await warning.count(), 1);
  await warning.locator("summary").click();
  const details = JSON.parse(await warning.locator("pre").textContent());
  assert.equal(details.operation, "netlist.always.resolve");
  assert.equal(details.code, "netlist.always-partial");
  assert.equal(details.moduleName, "rtl");
  assert.equal(details.view, "single");
  assert.ok(details.documentId);
  assert.equal(details.diagnostics[0].code, "always-unsupported-statement");
  assert.equal(details.diagnostics[0].span.line, 3);
  assert.equal(details.diagnostics[0].partial, true);
  const pending = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const rows = (await readFile(await (await pending).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(rows.find(row => row.details?.operation === "netlist.always.resolve")?.details, details);
  assert.deepEqual(errors, []);
  await page.close();
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });

console.log("RTL unsupported syntax recovery and Process Log details/JSONL passed.");
