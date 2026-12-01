import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = `// timing-scope-source-must-not-appear-in-jsonl
module Core(input a, output z); BUF u (.A(a), .Z(z)); endmodule
module Root(input a, output z); Core i (.a(a), .z(z)); endmodule`;
const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
const timing = (scope) => `@module ${scope}\npoint at rt slack\nRoot/i/u/Z 2 1 -1`;

const result = await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  page.setDefaultTimeout(30000);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(url);
  await page.locator("#schematicMount svg").waitFor();
  await page.locator("#toggleProcessLogButton").click();
  await page.locator("#clearProcessLogButton").click();
  await page.locator("#fileInput").setInputFiles([file("left.v", source), file("right.v", source)]);

  const openCore = async (side) => {
    if (!await page.locator("#navigatorPanel").isVisible()) await page.locator("#toggleNavigatorButton").click();
    await page.locator('[data-nav-tab="hierarchy"]').click();
    if (!await page.locator("#moduleHierarchyMenu").evaluate((element) => element.open)) {
      await page.locator("#moduleHierarchySummary").click();
    }
    await page.locator("#moduleHierarchyFilter").fill("Core");
    const name = `Core [${side}.v]`, rootName = `Root [${side}.v]`;
    await page.locator(`[data-module-hierarchy-name="${name}"][data-module-hierarchy-root="${rootName}"]`).click();
    await page.waitForFunction((name) => document.querySelector("#moduleHierarchyCurrent").textContent.includes(name), name);
    await page.locator('#schematicMount [data-node-id="cell:u"]').waitFor();
  };
  const detailsFor = async (code, moduleName, fileName) => {
    const wanted = { code, moduleName, fileName };
    const sequence = await page.waitForFunction((wanted) => {
      const rows = [...document.querySelectorAll("#processLogList li")].reverse();
      for (const row of rows) {
        try {
          const details = JSON.parse(row.querySelector("pre").textContent);
          if (Object.entries(wanted).every(([key, value]) => details[key] === value)) return row.dataset.logSequence;
        } catch {}
      }
      return null;
    }, wanted);
    const row = page.locator(`#processLogList li[data-log-sequence="${await sequence.jsonValue()}"]`);
    if (!await row.locator("details").evaluate((element) => element.open)) await row.locator("summary").click();
    return JSON.parse(await row.locator("details[open] pre").innerText());
  };

  await openCore("left");
  await page.locator("#timingInput").setInputFiles(file("qualified-root.txt", timing("Root [left.v]")));
  const matched = await detailsFor("timing.matched", "Core [left.v]", "qualified-root.txt");
  assert.equal(matched.operation, "timing.match");
  assert.equal(matched.matchedRecordCount, 1);
  assert.equal(matched.occurrencePath, "i");
  assert.deepEqual(matched.excludedReasons, {});
  await page.locator('#schematicMount [data-node-id="cell:u"] .timing-badge').waitFor();

  await openCore("right");
  const otherFile = await detailsFor("timing.no-applicable-records", "Core [right.v]", "qualified-root.txt");
  assert.equal(otherFile.matchedRecordCount, 0);
  assert.equal(otherFile.excludedReasons["no-occurrence-under-scope"], 1);
  assert.equal(await page.locator("#schematicMount .timing-badge").count(), 0);

  await openCore("left");
  await page.locator("#timingInput").setInputFiles(file("ambiguous-root.txt", timing("Root")));
  const ambiguous = await detailsFor("timing.ambiguous-module-name", "Core [left.v]", "ambiguous-root.txt");
  assert.equal(ambiguous.operation, "timing.match");
  assert.equal(ambiguous.sessionId, "single");
  assert.ok(ambiguous.documentId);
  assert.ok(Number.isInteger(ambiguous.requestId));
  assert.equal(ambiguous.matchedRecordCount, 0);
  assert.equal(ambiguous.excludedReasons["ambiguous-module-name"], 1);
  assert.equal(ambiguous.excludedExamples[0].point, "Root/i/u/Z");
  assert.equal(ambiguous.excludedExamples[0].line, 3);
  assert.equal(await page.locator("#schematicMount .timing-badge").count(), 0);

  const waiting = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const download = await waiting;
  assert.equal(download.suggestedFilename(), "netlist-process-log.jsonl");
  let jsonl = "";
  for await (const chunk of await download.createReadStream()) jsonl += chunk.toString("utf8");
  const entries = jsonl.trim().split(/\r?\n/).map(JSON.parse);
  const warnings = entries.filter((entry) => entry.details?.code === "timing.ambiguous-module-name");
  assert.deepEqual(warnings.map(({ level, details }) => [level, details]), [["warning", ambiguous]]);
  assert.ok(entries.some((entry) => entry.details?.code === "timing.matched" &&
    entry.details.moduleName === "Core [left.v]" && entry.details.matchedRecordCount === 1));
  assert.ok(entries.some((entry) => entry.details?.code === "timing.no-applicable-records" &&
    entry.details.moduleName === "Core [right.v]" && entry.details.matchedRecordCount === 0));
  assert.equal(entries.filter((entry) => entry.level === "error").length, 0);
  assert.doesNotMatch(jsonl, /timing-scope-source-must-not-appear-in-jsonl/);
  assert.deepEqual(pageErrors, []);
  await page.close();
  return { workflow: "qualified-hierarchy-root-identity", matchedPoints: 1, otherFileMatchedPoints: 0,
    ambiguityWarnings: warnings.length, logDetailsAndJsonl: "passed", pageErrors };
}, { root, chromium, executablePath: process.env.NGB_CHROME });
console.log(JSON.stringify({ ...result, cleanup: "passed" }));
