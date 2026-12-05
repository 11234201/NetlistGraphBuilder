import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
const library = `library(old) { type(word) { bit_from:7; bit_to:0; bit_width:8; }
  cell(OLD_BUF) { pin(A) { direction:input; } pin(Y) { direction:output; function:"A"; } }
  cell(OLD_BUS) { bus(A) { bus_type:word; direction:input; } bus(Y) { bus_type:word; direction:output; } } }`;

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const canvas = page.locator("#schematicMount");
  const add = canvas.locator('[data-operator-family="ADD"]');
  try {
    await page.goto(url);
    await page.locator("#libertyInput").setInputFiles(file("old.lib", library));
    await page.waitForFunction(() => document.querySelector("#libertySummary").textContent.includes("old.lib"));
    const scalar = "module scalar(input [7:0] a,b,output y);OLD_BUF u(.A(a+b),.Y(y));endmodule";
    const bus = "module bus(input [3:0] a,b,output [7:0] y);OLD_BUS u(.A(a+b),.Y(y));endmodule";
    await page.locator("#fileInput").setInputFiles(file("old_cells.v", `${scalar}\n${bus}`));
    await add.waitFor();
    await page.waitForFunction(() => document.querySelector('#schematicMount [data-operator-family="ADD"]')?.getAttribute("aria-label")?.includes("out 1"));
    assert.match(await add.getAttribute("aria-label"), /self 8.*eval 8.*out 1/);
    await canvas.locator('[data-node-id="cell:u"] .node-shape').first().click();
    const details = await page.locator("#selectionDetails").innerText();
    assert.match(details, /library/);
    await page.locator("#compareButton").click();
    await page.locator('#leftSchematicMount [data-operator-family="ADD"]').waitFor();
    await page.locator('#rightSchematicMount [data-operator-family="ADD"]').waitFor();
    const compared = await page.locator('#leftSchematicMount [data-operator-family="ADD"], #rightSchematicMount [data-operator-family="ADD"]')
      .evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-label")));
    assert.ok(compared.some(label => /self 8.*eval 8.*out 1/.test(label)));
    assert.ok(compared.some(label => /self 4.*eval 8.*out 8/.test(label)));
    await page.locator("#compareOptionsMenu > summary").click();
    await page.locator("#exitCompareButton").click();

    await page.locator("#fileInput").setInputFiles(file("bad_output.v",
      "module bad_output(input [7:0] a,b);OLD_BUF u(.A(a+b),.Y(a+b));endmodule"));
    await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Loaded bad_output.v"));
    await add.waitFor();
    const waiting = page.waitForEvent("download");
    await page.locator("#exportProcessLogButton").evaluate(element => element.click());
    const records = (await readFile(await (await waiting).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
    const failures = records.filter(record => record.details?.operation === "netlist.expressions.resolve" && record.details.moduleName === "bad_output");
    assert.equal(failures.length, 1);
    const failure = failures[0];
    assert.equal(failure.details.code, "netlist.expressions-partial");
    assert.ok(failure.details.documentId && failure.details.requestId);
    assert.ok(failure.details.diagnostics.some(item => item.code === "invalid-output-connection" && item.pin === "Y" && item.span?.line));
    if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") await page.locator("#toggleProcessLogButton").click();
    const row = page.locator("#processLogList li").filter({ hasText: failure.message }).last();
    await row.locator("summary").click();
    assert.deepEqual(JSON.parse(await row.locator("details[open] pre").innerText()), failure.details);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME });

console.log("Liberty scalar/bus expression widths agree in Single and Compare; invalid output retains matching Log/JSONL diagnostics.");
