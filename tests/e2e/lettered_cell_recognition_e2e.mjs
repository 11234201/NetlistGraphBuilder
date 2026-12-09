import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const file = (name, source) => ({ name, mimeType: "text/plain", buffer: Buffer.from(source) });
const validSource = `module lettered(input a,input b,input c,input d,
  output aoi21,output aoi22,output oai21,output oai22,
  output fs,output fc,output fs_open,output hs,output hc);
  AOI21X1 u_aoi21(.A(a),.B(b),.C(c),.Y(aoi21));
  AOI22X1 u_aoi22(.A(a),.B(b),.C(c),.D(d),.Y(aoi22));
  OAI21X1 u_oai21(.A(a),.B(b),.C(c),.Y(oai21));
  OAI22X1 u_oai22(.A(a),.B(b),.C(c),.D(d),.Y(oai22));
  FAX1 u_fa(.A(a),.B(b),.C(c),.YS(fs),.YC(fc));
  FAX1 u_fa_open(.A(a),.B(b),.C(c),.YS(fs_open),.YC());
  HAX1 u_ha(.A(a),.B(b),.YS(hs),.YC(hc));
endmodule`;
const invalidSource = `module invalid_fa(input a,input b,output y);
  FAX1 bad(.A(a),.B(b),.YS(y));
endmodule`;

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, acceptDownloads: true });
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const node = (id) => page.locator(`#schematicMount [data-node-id="cell:${id}"]`).first();
  try {
    await page.goto(url);
    await page.locator("#fileInput").setInputFiles(file("lettered.v", validSource));
    for (const [id, kind, title] of [["u_aoi21", "aoi", "AOI21"], ["u_aoi22", "aoi", "AOI22"],
      ["u_oai21", "oai", "OAI21"], ["u_oai22", "oai", "OAI22"],
      ["u_fa", "fa", "FA"], ["u_fa_open", "fa", "FA"], ["u_ha", "ha", "HA"]]) {
      await node(id).waitFor();
      const classes = (await node(id).getAttribute("class")).split(/\s+/);
      assert.ok(classes.includes(kind), `${id} uses ${kind}`);
      assert.ok(!classes.includes("blackbox"), `${id} is not a blackbox`);
      assert.equal((await node(id).locator(".gate-kind").textContent()).trim(), title);
    }

    await node("u_fa").locator(".node-shape").first().click();
    await page.locator("#editCellDefinitionButton").click();
    assert.equal(await page.locator("#cellDefinitionGateKind").inputValue(), "AUTO");
    for (const [pin, direction] of [["A", "input"], ["B", "input"], ["C", "input"],
      ["YS", "output"], ["YC", "output"]]) {
      assert.equal(await page.locator(`#cellDefinitionBody [data-cell-config-pin="${pin}"]`).inputValue(), direction);
    }
    await page.locator("#cancelCellDefinitionButton").click();

    await page.locator("#fileInput").setInputFiles(file("invalid_fa.v", invalidSource));
    await node("bad").waitFor();
    if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") {
      await page.locator("#toggleProcessLogButton").click();
    }
    await page.locator("#processLogList li").filter({ hasText: "cell definition(s) could not be verified" }).waitFor();
    const waiting = page.waitForEvent("download");
    await page.locator("#exportProcessLogButton").click();
    const entries = (await readFile(await (await waiting).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
    assert.deepEqual(entries.filter((entry) => entry.details?.operation === "cell.recognize" &&
      entry.details.moduleName === "lettered"), []);
    const warnings = entries.filter((entry) => entry.details?.operation === "cell.recognize" &&
      entry.details.moduleName === "invalid_fa");
    assert.equal(warnings.length, 1);
    const warning = warnings[0];
    assert.equal(warning.level, "warning");
    assert.equal(warning.details.code, "cell.naming-unverified");
    assert.ok(warning.details.documentId && warning.details.requestId);
    assert.equal(warning.details.diagnostics[0].code, "naming-interface-mismatch");
    assert.equal(warning.details.diagnostics[0].cellType, "FAX1");
    assert.deepEqual(warning.details.diagnostics[0].span, { line: 2, column: 3 });
    const row = page.locator(`#processLogList li[data-log-sequence="${warning.sequence}"]`);
    await row.locator("summary").click();
    assert.deepEqual(JSON.parse(await row.locator("details[open] pre").innerText()), warning.details);
    assert.deepEqual(pageErrors, []);
    console.log("Lettered cell recognition, Auto directions, Log details and JSONL passed.");
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME });
