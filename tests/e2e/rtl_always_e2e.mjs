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
const registers = ["rtl", "peer"].map(name => `module ${name}(input clk,rst_n,en,input [7:0] d,output reg [7:0] q);
  always_ff @(posedge clk or negedge rst_n) if (!rst_n) q <= 8'hA5; else if (en) q <= d;
endmodule`).join("\n");

async function select(page, selector, value) {
  const target = page.locator(selector);
  for (const menu of await target.locator("xpath=ancestor::details").all()) {
    if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
  }
  await target.selectOption(value);
  if (await page.locator("#settingsMenu").evaluate(element => element.open)) await page.locator("#settingsMenu > summary").click();
}

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/src/netlist/always_graph.js", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("export function lowerAlwaysBlocks(", "function lowerActualAlwaysBlocks(");
    await route.fulfill({ response, body: body + `
      export function lowerAlwaysBlocks(...args) {
        if (globalThis.injectAlwaysFailure) throw Object.assign(new Error("Injected RTL lowering failure", {
          cause: new Error("Original RTL lowering cause") }), { code: "TEST_ALWAYS_FAILURE" });
        return lowerActualAlwaysBlocks(...args);
      }
    ` });
  });
  await page.route("**/src/netlist/expression_graph.js", async route => {
    const response = await route.fetch();
    const defaultBudget = "maximumOperators = EXPRESSION_GRAPH_LIMITS.maximumOperators";
    const body = await response.text();
    assert.ok(body.includes(defaultBudget));
    await route.fulfill({ response, body: body.replace(defaultBudget,
      'maximumOperators = module.name === "budget_limited" ? 1 : EXPRESSION_GRAPH_LIMITS.maximumOperators') });
  });
  await page.goto(url);
  await page.locator("#fileInput").setInputFiles({ name: "broken.v", mimeType: "text/plain", buffer: Buffer.from("garbage") });
  if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
  const parseFailure = page.locator("#processLogList li.level-error").filter({ hasText: "Design parse failed" });
  await parseFailure.waitFor({ state: "attached" });
  assert.equal(await parseFailure.count(), 1);
  await parseFailure.locator("summary").click();
  const parseDetails = JSON.parse(await parseFailure.locator("pre").textContent());
  assert.equal(parseDetails.operation, "import.netlist");
  assert.equal(parseDetails.code, "netlist.parse-failed");
  assert.equal(parseDetails.fileName, "broken.v");
  assert.match(parseDetails.error.message, /No module declarations found/);
  assert.match(parseDetails.error.stack, /importSource/);
  const parseDownload = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const parseRows = (await readFile(await (await parseDownload).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(parseRows.filter(row => row.details?.code === "netlist.parse-failed").length, 1);
  assert.deepEqual(parseRows.find(row => row.details?.code === "netlist.parse-failed")?.details, parseDetails);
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
  const badCase = `module bad_case(input a, output logic y);
    always_comb case (a) default y = 1; endcase
    BUF survivor(.A(a),.Y(y));
  endmodule`;
  await page.locator("#fileInput").setInputFiles({ name: "bad_case.v", mimeType: "text/plain", buffer: Buffer.from(badCase) });
  await page.locator('#schematicMount .node[data-node-id="cell:survivor"]').waitFor();
  const caseWarning = page.locator("#processLogList li.level-warning").filter({ hasText: "RTL process warning" })
    .filter({ hasText: '"moduleName": "bad_case"' });
  await caseWarning.waitFor({ state: "attached" });
  assert.equal(await caseWarning.count(), 1);
  await caseWarning.locator("summary").click();
  const caseDetails = JSON.parse(await caseWarning.locator("pre").textContent());
  assert.equal(caseDetails.operation, "netlist.always.resolve");
  assert.ok(caseDetails.diagnostics.some(entry => entry.code === "always-unsupported-statement" && entry.span.line === 2));
  assert.equal(await page.locator('#schematicMount [data-operator-family="MUX"]').count(), 0);
  const caseDownload = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const caseRows = (await readFile(await (await caseDownload).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(caseRows.find(row => row.details?.moduleName === "bad_case" && row.details.operation === "netlist.always.resolve")?.details, caseDetails);
  await page.locator("#toggleProcessLogButton").click();
  await page.locator("#fileInput").setInputFiles({ name: "registers.v", mimeType: "text/plain", buffer: Buffer.from(registers) });
  const dff = page.locator('#schematicMount [data-operator-family="DFF"]');
  await dff.waitFor();
  assert.equal(await dff.count(), 1);
  await dff.locator(".node-shape").first().click();
  assert.match(await page.locator("#selectionDetails").textContent(), /RTL always_ff/);
  await select(page, "#layoutProviderSelect", "elk-layered");
  await page.locator("#statusBar").filter({ hasText: /Ready.*ELK/i }).waitFor();
  await page.evaluate(() => { globalThis.injectAlwaysFailure = true; globalThis.previousRtlSvg = document.querySelector("#schematicMount svg"); });
  await select(page, "#netlistConnectionModeSelect", "bits");
  await page.locator("#statusBar").filter({ hasText: "Layout failed: Injected RTL lowering failure" }).waitFor();
  assert.equal(await page.locator("#netlistConnectionModeSelect").inputValue(), "bus");
  assert.equal(await page.evaluate(() => document.querySelector("#schematicMount svg") === globalThis.previousRtlSvg), true);
  if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
  const failure = page.locator("#processLogList li.level-error").filter({ hasText: "Injected RTL lowering failure" });
  assert.equal(await failure.count(), 1);
  await failure.locator("summary").click();
  const failureDetails = JSON.parse(await failure.locator("pre").textContent());
  assert.equal(failureDetails.operation, "layout.provider");
  assert.equal(failureDetails.code, "layout.provider-failed");
  assert.equal(failureDetails.outcome, "retained-workspace");
  assert.ok(failureDetails.documentId && failureDetails.requestId && failureDetails.jobId);
  assert.equal(failureDetails.error.code, "TEST_ALWAYS_FAILURE");
  assert.equal(failureDetails.error.cause.message, "Original RTL lowering cause");
  assert.match(failureDetails.error.stack, /lowerAlwaysBlocks/);
  const failureDownload = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const failureRows = (await readFile(await (await failureDownload).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(failureRows.find(row => row.details?.error?.code === "TEST_ALWAYS_FAILURE")?.details, failureDetails);
  await page.locator("#toggleProcessLogButton").click();
  await page.evaluate(() => { globalThis.injectAlwaysFailure = false; });
  await select(page, "#netlistConnectionModeSelect", "bits");
  await page.locator("#statusBar").filter({ hasText: /Ready.*ELK/i }).waitFor();
  assert.equal(await dff.count(), 1);
  await page.locator("#compareButton").click();
  await page.locator("#statusBar").filter({ hasText: "Compare ready" }).waitFor();
  for (const id of ["leftSchematicMount", "rightSchematicMount"]) {
    assert.equal(await page.locator(`#${id} [data-operator-family="DFF"]`).count(), 1);
  }
  await page.locator("#compareButton").click();
  const combinational = ["comb", "peer"].map(name => `module ${name}(input en,input [7:0] a,b,output logic [7:0] y);
    always_comb begin y = a; if (en) y = b + 8'd1; end
  endmodule`).join("\n");
  await page.locator("#fileInput").setInputFiles({ name: "combinational.v", mimeType: "text/plain", buffer: Buffer.from(combinational) });
  const mux = page.locator('#schematicMount [data-operator-family="MUX"]');
  await mux.waitFor();
  assert.equal(await page.locator('#schematicMount [data-operator-family="ADD"]').count(), 1);
  assert.equal(await dff.count(), 0);
  await mux.locator(".node-shape").first().click();
  assert.match(await page.locator("#selectionDetails").textContent(), /RTL always_comb/);
  await page.locator("#compareButton").click();
  await page.locator("#statusBar").filter({ hasText: "Compare ready" }).waitFor();
  for (const id of ["leftSchematicMount", "rightSchematicMount"]) {
    assert.equal(await page.locator(`#${id} [data-operator-family="MUX"]`).count(), 1);
  }
  await page.locator("#compareButton").click();
  const latch = `module incomplete(input en,a,output logic y);
    always_comb if (en) y = a;
  endmodule`;
  await page.locator("#fileInput").setInputFiles({ name: "incomplete.v", mimeType: "text/plain", buffer: Buffer.from(latch) });
  if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
  const latchWarning = page.locator("#processLogList li.level-warning").filter({ hasText: "RTL process warning" })
    .filter({ hasText: '"moduleName": "incomplete"' });
  await latchWarning.waitFor({ state: "attached" });
  await latchWarning.locator("summary").click();
  const latchDetails = JSON.parse(await latchWarning.locator("pre").textContent());
  assert.equal(latchDetails.operation, "netlist.always.resolve");
  assert.equal(latchDetails.moduleName, "incomplete");
  assert.ok(latchDetails.diagnostics.some(item => item.code === "always-inferred-latch" && item.span.line === 2));
  assert.equal(await mux.count(), 0);
  const latchDownload = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const latchRows = (await readFile(await (await latchDownload).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(latchRows.find(row => row.details?.moduleName === "incomplete" && row.details.operation === "netlist.always.resolve")?.details, latchDetails);
  const budgetFailure = `module budget_limited(input clk, input [3:0] a,b, output reg [3:0] q,r, output y);
    always @(posedge clk) begin q <= a + b; r <= a ^ b; end
    BUF survivor(.A(a[0]),.Y(y));
  endmodule`;
  await page.locator("#fileInput").setInputFiles({ name: "budget_limited.v", mimeType: "text/plain", buffer: Buffer.from(budgetFailure) });
  await page.locator('#schematicMount .node[data-node-id="cell:survivor"]').waitFor();
  assert.equal(await page.locator('#schematicMount [data-operator-family="DFF"], #schematicMount [data-operator-family="ADD"], #schematicMount [data-operator-family="XOR"]').count(), 0);
  if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
  const budgetWarning = page.locator("#processLogList li.level-warning").filter({ hasText: "RTL process warning" })
    .filter({ hasText: '"moduleName": "budget_limited"' });
  await budgetWarning.waitFor({ state: "attached" });
  assert.equal(await budgetWarning.count(), 1);
  await budgetWarning.locator("summary").click();
  const budgetDetails = JSON.parse(await budgetWarning.locator("pre").textContent());
  assert.equal(budgetDetails.operation, "netlist.always.resolve");
  assert.ok(budgetDetails.documentId && budgetDetails.requestId);
  assert.equal(budgetDetails.count, 1);
  const [budgetDiagnostic] = budgetDetails.diagnostics;
  assert.equal(budgetDiagnostic.code, "always-lowering-budget");
  assert.equal(budgetDiagnostic.reason, "expression-operator-budget");
  assert.equal(budgetDiagnostic.rolledBack, true);
  assert.equal(budgetDiagnostic.ownerSpan.line, 2);
  const budgetDownload = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const budgetRows = (await readFile(await (await budgetDownload).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(budgetRows.find(row => row.details?.moduleName === "budget_limited" && row.details.operation === "netlist.always.resolve")?.details, budgetDetails);
  assert.deepEqual(errors, []);
  await page.close();
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });

console.log("RTL sequential/combinational Single/Compare, failure recovery and Process Log details/JSONL passed.");
