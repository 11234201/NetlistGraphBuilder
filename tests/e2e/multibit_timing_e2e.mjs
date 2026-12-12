import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(url);
    await page.locator("#schematicMount svg").waitFor();
    await page.locator("#toggleProcessLogButton").click();
    await page.locator("#clearProcessLogButton").click();
    const detailsFor = async (code, fileName) => {
      const sequence = await page.waitForFunction(({ code, fileName }) => {
        for (const row of [...document.querySelectorAll("#processLogList li")].reverse()) {
          try {
            const details = JSON.parse(row.querySelector("pre").textContent);
            if (details.code === code && details.fileName === fileName) return row.dataset.logSequence;
          } catch {}
        }
        return null;
      }, { code, fileName });
      const row = page.locator(`#processLogList li[data-log-sequence="${await sequence.jsonValue()}"]`);
      if (!await row.locator("details").evaluate(element => element.open)) await row.locator("summary").click();
      return JSON.parse(await row.locator("details[open] pre").innerText());
    };
    await page.locator("#fileInput").setInputFiles(file("ranges.v", `// timing-source-private-marker
      module ranges(input [3:0] a,output [3:0] y);
        BUF u (.A(a), .Y(y));
      endmodule`));
    await page.locator("#statusBar").filter({ hasText: "Loaded ranges.v" }).waitFor();
    await page.locator('#schematicMount [data-node-id="cell:u"]').waitFor();
    await page.locator("#timingInput").setInputFiles(file("ranges.txt", "@module ranges\npoint slack kind\ny[3:0] -0.5 net"));
    const matched = await detailsFor("timing.matched", "ranges.txt");
    assert.equal(matched.matchedRecordCount, 1);
    assert.equal(matched.sessionId, "single");
    await page.locator('#schematicMount [data-node-id="cell:u"] .timing-badge').first().waitFor();

    await page.locator("#fileInput").setInputFiles(file("conflict.v", `module conflict(input [8191:0] a,b,output [8191:0] y);
      BUF u (.A(a), .Y(y)); BUF v (.A(b), .Y(y)); endmodule`));
    await page.locator("#statusBar").filter({ hasText: "Loaded conflict.v" }).waitFor();
    await page.locator('#schematicMount [data-node-id="cell:v"]').waitFor();
    await page.locator("#timingInput").setInputFiles(file("conflict.txt", "@module conflict\npoint slack kind\ny[8191:0] -0.5 net"));
    const conflict = await detailsFor("timing.partial-match", "conflict.txt");
    assert.equal(conflict.operation, "timing.match");
    assert.equal(conflict.moduleName, "conflict");
    assert.equal(conflict.matchedRecordCount, 0);
    assert.equal(conflict.unresolvedPins.reasons["multiple-net-drivers"], 1);
    assert.ok(conflict.documentId && Number.isInteger(conflict.requestId));
    assert.equal(await page.locator("#schematicMount .timing-badge").count(), 0);

    await page.locator("#fileInput").setInputFiles(file("ports.v", `module ports(input [3:0] a,output [3:0] y);
      BUF u (.A(a),.Y(y)); endmodule`));
    await page.locator("#statusBar").filter({ hasText: "Loaded ports.v" }).waitFor();
    await page.locator('#schematicMount [data-node-id="cell:u"]').waitFor();
    await page.locator("#timingInput").setInputFiles(file("ports.txt",
      "@module ports\npoint slack kind\na -0.2 port\ny[2:1] -0.7 port\na[4:3] -99 port"));
    const invalidPort = await detailsFor("timing.partial-match", "ports.txt");
    assert.equal(invalidPort.operation, "timing.match");
    assert.equal(invalidPort.moduleName, "ports");
    assert.equal(invalidPort.matchedRecordCount, 2);
    assert.equal(invalidPort.unmatchedRecordCount, 1);
    assert.equal(invalidPort.unmatchedExamples[0].point, "a[4:3]");
    assert.equal(invalidPort.unmatchedExamples[0].line, 5);
    const mode = page.locator("#netlistConnectionModeSelect");
    for (const menu of await mode.locator("xpath=ancestor::details").all()) {
      if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
    }
    await mode.selectOption("bits");
    await page.waitForFunction(() => document.querySelectorAll('#schematicMount [data-kind="input"] .timing-badge').length === 4);
    assert.equal(await page.locator('#schematicMount [data-kind="output"] .timing-badge').count(), 2);
    assert.equal(await page.locator('#schematicMount [data-label="y[0]"] .timing-badge').count(), 0);
    assert.doesNotMatch(await page.locator("#schematicMount").innerText(), /-99/);
    const portLod = await page.evaluate(() => {
      const canvas = document.querySelector("#schematicMount");
      const annotated = document.querySelector('#schematicMount [data-kind="input"] .port-label-with-badge');
      const plain = document.querySelector('#schematicMount [data-label="y[0]"] .port-label');
      const badge = annotated?.parentElement.querySelector(".timing-badge-port");
      if (!annotated || !plain || !badge) return null;
      const wasLowDetail = canvas.classList.contains("is-low-detail");
      const centerOffset = (label) => {
        const text = label.getBoundingClientRect();
        const shape = label.parentElement.querySelector(".node-shape").getBoundingClientRect();
        return text.y + text.height / 2 - shape.y - shape.height / 2;
      };
      canvas.classList.remove("is-low-detail");
      const normalOffset = centerOffset(annotated);
      canvas.classList.add("is-low-detail");
      const result = { normalOffset, annotatedOffset: centerOffset(annotated), plainOffset: centerOffset(plain),
        annotatedVisible: getComputedStyle(annotated).display !== "none",
        plainVisible: getComputedStyle(plain).display !== "none",
        badgeHidden: getComputedStyle(badge).display === "none" };
      canvas.classList.toggle("is-low-detail", wasLowDetail);
      return result;
    });
    assert.ok(portLod?.annotatedVisible && portLod.plainVisible && portLod.badgeHidden);
    assert.ok(Math.abs(portLod.annotatedOffset - portLod.plainOffset) < 2, "LOD recenters a timed port name");
    assert.ok(Math.abs(portLod.normalOffset - portLod.plainOffset) >
      Math.abs(portLod.annotatedOffset - portLod.plainOffset) + 1, "timing keeps its normal two-line layout");
    await mode.selectOption("bus");
    await page.waitForFunction(() => document.querySelectorAll('#schematicMount [data-kind="input"] .timing-badge').length === 1);

    await page.locator("#fileInput").setInputFiles(file("rotation.v", `module rotation(input [3:0] a,output [3:0] y);
      assign y={a[2:0],a[3]}; endmodule`));
    await page.locator("#statusBar").filter({ hasText: "Loaded rotation.v" }).waitFor();
    await page.locator('#schematicMount [data-kind="input"][data-label="a [3:0]"]').waitFor();
    await page.locator("#timingInput").setInputFiles(file("rotation.txt",
      "@module rotation\npoint slack kind\na[0] -0.1 port\na[3] -0.9 port"));
    await detailsFor("timing.matched", "rotation.txt");
    const busBadge = page.locator('#schematicMount [data-kind="input"] .timing-badge');
    await busBadge.waitFor();
    assert.match(await busBadge.textContent(), /-0\.9/);
    const waiting = page.waitForEvent("download");
    await page.locator("#exportProcessLogButton").click();
    let jsonl = "";
    for await (const chunk of await (await waiting).createReadStream()) jsonl += chunk.toString("utf8");
    const entries = jsonl.trim().split(/\r?\n/).map(JSON.parse);
    const warnings = entries.filter(entry => entry.details?.code === "timing.partial-match" && entry.details.fileName === "conflict.txt");
    assert.deepEqual(warnings.map(({ level, details }) => [level, details]), [["warning", conflict]]);
    assert.ok(entries.some(entry => entry.level === "warning" && entry.details?.fileName === "ports.txt" &&
      entry.details?.code === "timing.partial-match" && entry.details.unmatchedExamples?.[0]?.point === "a[4:3]"));
    assert.doesNotMatch(jsonl, /timing-source-private-marker/);
    assert.deepEqual(errors, []);
    console.log("Imported bus-range Timing, compact driver conflicts, Log details and JSONL passed.");
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME });
