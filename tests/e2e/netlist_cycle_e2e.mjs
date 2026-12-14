import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const open = (name, source) => page.locator("#fileInput").setInputFiles({
    name, mimeType: "text/plain", buffer: Buffer.from(source)
  });
  await page.goto(url);
  await page.locator("#schematicMount svg").waitFor();
  await open("mixed.v", `module top(input a,output y,z);
  wire x,w,p;
  assign x=w;
  assign w=x;
  assign z=x;
  assign p=a;
  assign y=p;
endmodule`);
  const assigns = page.locator('#schematicMount .node[data-node-id^="assign:"]');
  await assigns.first().waitFor({ state: "attached" });
  assert.equal(await assigns.count(), 3);
  const toggle = page.locator("#toggleProcessLogButton");
  if (!await page.locator("#processLogList").isVisible()) await toggle.click();
  const row = page.locator("#processLogList li.level-warning").filter({ hasText: "connection warning" });
  await row.locator("summary").click();
  const details = JSON.parse(await row.locator("details[open] pre").innerText());
  assert.equal(details.code, "netlist.connections-partial");
  assert.equal(details.operation, "netlist.connections.resolve");
  assert.equal(details.view, "single");
  assert.equal(details.moduleName, "top");
  assert.ok(details.documentId && Number.isInteger(details.documentRevision));
  const [diagnostic] = details.diagnostics;
  assert.equal(diagnostic.code, "alias-cycle");
  assert.equal(diagnostic.cycleNodes, 2);
  assert.equal(diagnostic.cycleCount, 1);
  assert.equal(diagnostic.span.line, 4);
  await toggle.click();
  await open("rotate.v", "module rotate(output [7:0] y); assign y={y[6:0], y[7]^y[0]}; endmodule");
  await page.locator('#schematicMount .edge[data-bus-width="8"]').first().waitFor({ state: "attached" });
  assert.equal(await assigns.count(), 0);
  assert.match(await page.locator("#statusBar").innerText(), /Loaded rotate\.v|Ready \(AnchorLayered\)/);
  await open("cross.v", `module top(input a, output y); leaf u(.a(a),.y(y)); endmodule
    module leaf(input a, output y); wire n0,n1;
      OR2_X1 merge(.A1(a),.A2(n1),.ZN(n0)); BUF_X1 gate0(.A(n0),.Z(n1)); assign y=n1;
    endmodule`);
  await page.locator('#schematicMount [data-node-id="cell:u"]').waitFor();
  await page.locator("#showPathButton").click();
  await page.locator("#pathAcrossHierarchy").check();
  for (const [name, side] of [["top/a", "starts"], ["top/y", "ends"]]) {
    await page.locator("#pathFind").fill(name);
    await page.locator("#pathCandidates .path-row").filter({ hasText: name }).first()
      .locator(`[data-path-action="${side}"]`).click();
  }
  await page.locator('#pathPanel [data-path-action="apply"]').click();
  await page.locator('#pathReportDialog [data-path-action="close-report"]').click();
  assert.match(await page.locator("#pathMessage").innerText(), /feedback detected/);
  await toggle.click();
  const pathRow = page.locator("#processLogList li.level-warning").filter({ hasText: "Show Path returned partial" });
  await pathRow.locator("summary").click();
  const path = JSON.parse(await pathRow.locator("details[open] pre").innerText());
  assert.equal(path.operation, "show-path.cross-hierarchy");
  assert.equal(path.code, "show-path.partial");
  assert.deepEqual(path.reasons, ["combinational-cycle"]);
  assert.ok(path.wireCount > 0);
  const pending = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const log = (await readFile(await (await pending).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  const warnings = log.filter(entry => entry.details?.code === "netlist.connections-partial");
  assert.deepEqual(warnings.map(entry => entry.details), [details]);
  assert.deepEqual(log.filter(entry => entry.details?.operation === path.operation && entry.level === "warning")
    .map(entry => entry.details), [path]);
  assert.ok(!log.some(entry => entry.level === "error" || entry.details?.code === "layout.provider-failed"));
  assert.deepEqual(errors, []);
  await page.close();
  console.log("Mixed aliases, XOR feedback bus, cross-hierarchy feedback and Log/JSONL passed.");
}, { root, chromium, executablePath: process.env.NGB_CHROME });
