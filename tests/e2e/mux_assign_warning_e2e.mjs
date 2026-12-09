import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const source = (rhs) => `module mux(input [3:0] a,b,input s,output [3:0] y);
  assign y[3:0]=${rhs}; endmodule`;

const result = await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ acceptDownloads: true });
  await page.goto(url);
  await page.locator("#schematicMount svg").waitFor();
  await page.locator("#toggleProcessLogButton").click();
  const parseRows = () => page.locator("#processLogList li").filter({ hasText: "Parsed 1 module(s)" });
  const upload = async (name, rhs) => {
    const count = await parseRows().count();
    await page.locator("#fileInput").setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(source(rhs)) });
    await page.waitForFunction((previous) => [...document.querySelectorAll("#processLogList li")]
      .filter((row) => row.textContent.includes("Parsed 1 module(s)")).length > previous, count);
    const row = parseRows().last();
    await row.locator("summary").click();
    return JSON.parse(await row.locator("details[open] pre").innerText());
  };

  const valid = await upload("valid_mux.v", "s?a[3:0]:b[3:0]");
  assert.equal(valid.fileName, "valid_mux.v");
  assert.equal(valid.code, "netlist.parsed");
  assert.equal(valid.diagnosticCount, 0);
  await page.locator("#schematicMount [data-node-id^='cell:_expression_node']").first().waitFor();

  const invalid = await upload("broken_mux.v", "s?a[3:0]:");
  assert.equal(invalid.fileName, "broken_mux.v");
  assert.equal(invalid.code, "netlist.parsed-with-warnings");
  assert.deepEqual(invalid.diagnosticExamples[0], {
    code: "unsupported-assign-expression", moduleName: "mux", severity: "warning",
    line: 2, column: 3, fileName: "broken_mux.v"
  });

  const downloadReady = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  let jsonl = "";
  for await (const chunk of await (await downloadReady).createReadStream()) jsonl += chunk.toString("utf8");
  const entries = jsonl.trim().split("\n").map(JSON.parse);
  assert.deepEqual(entries.find((entry) => entry.details?.fileName === "valid_mux.v" &&
    entry.details?.code === "netlist.parsed").details, valid);
  assert.deepEqual(entries.find((entry) => entry.details?.fileName === "broken_mux.v" &&
    entry.details?.code === "netlist.parsed-with-warnings").details, invalid);
  await page.close();
  return { valid: valid.code, invalid: invalid.code };
}, { root: fileURLToPath(new URL("../..", import.meta.url)), chromium, executablePath: process.env.NGB_CHROME });

console.log(JSON.stringify(result));
