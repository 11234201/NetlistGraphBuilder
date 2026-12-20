import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { importDesign, runInspectorCases } from "./inspector_test_helpers.mjs";

async function exportedDetails(page, level) {
  const active = page.locator(`#processLogList li.level-${level} details[open] pre`).last();
  const details = JSON.parse(await active.innerText());
  const pending = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const rows = (await readFile(await (await pending).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(rows.find(row => row.details?.code === details.code)?.details, details);
  return details;
}

async function verify({page}) {
  const phase = page.locator("#processLogPhaseFilter");
  const level = page.locator("#processLogLevelFilter");
  const log = page.locator("#toggleProcessLogButton");
  await log.click();
  await phase.selectOption("layout");
  await log.click();
  await importDesign(page, "invalid.v", "invalid netlist");
  const reveal = page.locator("#revealFilteredError");
  await reveal.waitFor();
  assert.equal(await phase.inputValue(), "layout");
  assert.equal(await page.locator("#processLogList li.level-error").count(), 0);
  await reveal.click();
  const failure = await exportedDetails(page, "error");
  assert.ok(failure.error.stack && failure.operation && failure.code);
  await page.locator("#restoreLogFilters").click();
  assert.equal(await phase.inputValue(), "layout");
  await log.click();
  await importDesign(page, "partial.v", "module good(input a, output y); BUF b(.A(a),.Y(y)); endmodule module broken(");
  await page.locator("#statusBar").filter({hasText:/parse warning/}).waitFor();
  assert.equal(await page.locator("#diagnosticsCount").innerText(), "0");
  await page.locator("#showDesignWarnings").click();
  const issue = await exportedDetails(page, "warning");
  assert.equal(issue.code, "netlist.parsed-with-warnings");
  assert.ok(issue.diagnosticExamples.some(item => item.moduleName === "broken" && item.code === "unterminated-module"));
  assert.ok(issue.documentRevision);
  await level.selectOption("");
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { value:{ writeText(text) {
      window.copiedRows = text.split("\n").map(JSON.parse);
      return new Promise(resolve => { window.releaseCopy = resolve; });
    } } });
  });
  await page.locator("#copyProcessLogButton").click();
  await level.selectOption("error");
  await page.locator("#clearProcessLogButton").click();
  const count = await page.evaluate(() => { window.releaseCopy(); return window.copiedRows.length; });
  assert.ok(count > 1);
  await page.locator("#statusBar").filter({hasText:`Copied ${count} log entry(s)`}).waitFor();
  assert.equal(await page.locator("#showDesignWarnings").isVisible(), false);
}

await runInspectorCases({run:verify});
console.log("Filtered error reveal and return, cross-module warnings, Log details, JSONL and delayed clipboard counts passed.");
