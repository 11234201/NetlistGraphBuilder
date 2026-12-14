import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
// Independently composed mechanism fixture, including an escaped port whose
// spelling overlaps an ambiguous timing path of a different explicit kind.
const source = String.raw`// source-marker-must-not-appear-in-jsonl
module A(input a,input b,input \wrap_A_B/g/Y ,output y,output q,output z,output w);
  prefixAND2suffix good(.A(a),.B(b),.Y(y));
  prefixAND2_INVtail ambiguous(.A(a),.B(b),.Y(q));
  prefixNAND2tail malformed(.A(a),.Y(z));
  BUF g(.A(a),.Y(w));
endmodule
module B(input a,output y); BUF g(.A(a),.Y(y)); endmodule`;
const muxSource = `module mux_demo(input [3:0] a,b,input [7:0] choices,input s,input [1:0] enables,
  output [3:0] y,p,bad);
  WORD_MUX word_select(.A(a),.B(b),.S(s),.Y(y));
  CORE_PMUX parallel_select(.A(a),.B(choices),.S(enables),.Y(p));
  BAD_MUX broken(.A(a),.B(b[0]),.S(s),.Y(bad));
endmodule`;
const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });

const result = await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  page.setDefaultTimeout(30000);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(url);
  await page.locator("#schematicMount svg").waitFor();
  await page.locator("#toggleProcessLogButton").click();
  await page.locator("#clearProcessLogButton").click();

  const detailsFor = async (code, count = 1) => {
    await page.waitForFunction(({ code, count }) => [...document.querySelectorAll("#processLogList li pre")]
      .filter((pre) => { try { return JSON.parse(pre.textContent).code === code; } catch { return false; } }).length >= count,
    { code, count });
    const row = page.locator("#processLogList li").filter({ hasText: code }).last();
    if (!await row.locator("details").evaluate((element) => element.open)) await row.locator("summary").click();
    return JSON.parse(await row.locator("details[open] pre").innerText());
  };

  // Operator captions and the Inspector's gate classification come from distinct fields.
  await page.locator("#toggleProcessLogButton").click();
  await page.locator("#fileInput").setInputFiles(file("mux-demo.v", muxSource));
  for (const [id, family, status] of [["word_select", "MUX", "verified"], ["parallel_select", "PMUX", "unknown"]]) {
    const node = page.locator(`#schematicMount [data-node-id="cell:${id}"]`);
    assert.equal(await node.getAttribute("data-operator-family"), family);
    assert.equal(await node.getAttribute("data-operator-status"), status);
    const caption = await node.locator(".gate-kind").textContent();
    if (family === "MUX") assert.equal(caption, "MUX");
    else assert.match(caption, /PMUX · unverified$/);
    await node.locator(".node-shape").click();
    const summary = page.locator("#inspectorPanel [data-inspector-summary]");
    await summary.locator("[data-selection-label]").filter({ hasText: id }).waitFor();
    assert.equal(await summary.locator('dt:text-is("Gate") + dd').textContent(), family.toLowerCase());
  }
  await page.locator("#toggleProcessLogButton").click();
  const muxNaming = await detailsFor("cell.naming-unverified");
  assert.equal(muxNaming.operation, "cell.recognize");
  assert.equal(muxNaming.moduleName, "mux_demo");
  assert.equal(muxNaming.view, "single");
  assert.ok(muxNaming.documentId && Number.isInteger(muxNaming.requestId));
  assert.equal(muxNaming.truncated, false);
  assert.ok(!muxNaming.diagnostics.some(entry => entry.instance === "word_select"));
  const broken = muxNaming.diagnostics.find(entry => entry.instance === "broken" && entry.code === "naming-interface-mismatch");
  assert.equal(broken?.cellType, "BAD_MUX");
  assert.equal(broken.span.line, 5);

  await page.locator("#fileInput").setInputFiles(file("naming-demo.v", source));
  await page.locator('#schematicMount [data-node-id="cell:malformed"]').waitFor();
  const naming = await detailsFor("cell.naming-unverified", 2);
  assert.ok(naming.documentRevision > muxNaming.documentRevision);
  assert.equal(naming.operation, "cell.recognize");
  assert.equal(naming.moduleName, "A");
  assert.equal(naming.view, "single");
  assert.equal(naming.side, null);
  assert.ok(naming.documentId);
  assert.ok(Number.isInteger(naming.requestId));
  assert.equal(naming.count, 2);
  assert.equal(naming.truncated, false);
  assert.deepEqual(naming.diagnostics.map(({ code, instance }) => [code, instance]).sort(), [
    ["naming-ambiguous", "ambiguous"], ["naming-interface-mismatch", "malformed"]
  ]);
  assert.ok(naming.diagnostics.every((entry) => entry.span.line > 0));
  assert.match(await page.locator('#schematicMount [data-node-id="cell:good"]').getAttribute("class"), /\band\b/);
  assert.equal(await page.locator('#schematicMount [data-node-id="cell:good"] .gate-kind').textContent(), "AND2");
  for (const id of ["ambiguous", "malformed"]) {
    assert.match(await page.locator(`#schematicMount [data-node-id="cell:${id}"]`).getAttribute("class"), /\bblackbox\b/);
  }

  await page.locator("#timingInput").setInputFiles(file("ambiguous-scope.txt",
    "# timing-marker-must-not-appear-in-jsonl\n@module wrap_A_B_tail\npoint at rt slack kind\ny 99 100 1 port"));
  const scopeTiming = await detailsFor("timing.ambiguous-module-name");
  assert.equal(scopeTiming.operation, "timing.match");
  assert.equal(scopeTiming.moduleName, "A");
  assert.equal(scopeTiming.sessionId, "single");
  assert.equal(scopeTiming.matchedRecordCount, 0);
  assert.equal(scopeTiming.excludedReasons["ambiguous-module-name"], 1);
  assert.equal(await page.locator("#schematicMount .timing-annotated").count(), 0);
  assert.equal(await page.locator("#schematicMount .timing-badge").count(), 0);

  // An exact escaped port must not authorize the suffix cell pin when kind=pin.
  await page.locator("#timingInput").setInputFiles(file("ambiguous-pin.txt",
    "@module A\npoint at rt slack kind\nwrap_A_B/g/Y 99 100 1 pin"));
  const pinTiming = await detailsFor("timing.ambiguous-module-name", 2);
  assert.equal(pinTiming.matchedRecordCount, 0);
  assert.equal(pinTiming.nameCandidateIssues["ambiguous-module-name"], 1);
  assert.equal(pinTiming.unmatchedExamples[0].kind, "pin");
  assert.equal(await page.locator("#schematicMount .timing-annotated").count(), 0);
  assert.equal(await page.locator("#schematicMount .timing-badge").count(), 0);

  const waiting = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const download = await waiting;
  assert.equal(download.suggestedFilename(), "netlist-process-log.jsonl");
  let jsonl = "";
  for await (const chunk of await download.createReadStream()) jsonl += chunk.toString("utf8");
  const rows = jsonl.trim().split(/\r?\n/).map(JSON.parse);
  const namingRows = rows.filter((entry) => entry.details?.code === "cell.naming-unverified");
  assert.deepEqual(namingRows.map((entry) => [entry.level, entry.details]), [["warning", muxNaming], ["warning", naming]],
    "timing redraws must not duplicate the existing naming warning");
  const timingRows = rows.filter((entry) => entry.details?.code === "timing.ambiguous-module-name");
  assert.deepEqual(timingRows.map((entry) => [entry.level, entry.details]), [["warning", scopeTiming], ["warning", pinTiming]]);
  assert.doesNotMatch(jsonl, /source-marker-must-not-appear-in-jsonl|timing-marker-must-not-appear-in-jsonl/);
  assert.ok(!jsonl.includes(source));
  assert.ok(!jsonl.includes(muxSource));
  assert.equal(rows.filter((entry) => entry.level === "error").length, 0, "expected ambiguity is a warning, not an error");
  assert.deepEqual(pageErrors, []);
  await page.close();
  return { workflow: "generic-naming-warnings-details-jsonl", namingWarnings: namingRows.length,
    timingWarnings: timingRows.length, unmatchedTimingPoints: 2, pageErrors };
}, { root, chromium, executablePath: process.env.NGB_CHROME });
console.log(JSON.stringify({ ...result, cleanup: "passed" }));
