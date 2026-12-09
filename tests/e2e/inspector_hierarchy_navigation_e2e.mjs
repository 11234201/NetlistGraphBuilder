import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const extraCells = Array.from({ length: 510 }, (_, index) =>
  `wire spare${index}; BUF spare_u${index}(.A(a),.Y(spare${index}));`).join("\n");
const source = `module leaf(a,y); input a; output y; BUF u0(.A(a),.Y(y)); endmodule
module child(a,y); input a; output y; leaf u_leaf(.a(a),.y(y)); endmodule
module top(a,y); input a; output y; wire n, orphan; child u_left(.a(a),.y(n)); child u_right(.a(n),.y(y)); child u_orphan(.a(a),.y(orphan));
${extraCells}
endmodule`;

const result = await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(url);
  await page.locator("#schematicMount svg").waitFor();
  await page.locator("#fileInput").setInputFiles({
    name: "hierarchy_navigation.v", mimeType: "text/plain", buffer: Buffer.from(source)
  });
  if (!await page.locator("#navigatorPanel").isVisible()) await page.locator("#toggleNavigatorButton").click();
  await page.locator('[data-nav-tab="hierarchy"]').click();
  if (!await page.locator("#moduleHierarchyMenu").evaluate(element => element.open)) {
    await page.locator("#moduleHierarchySummary").click();
  }
  await page.locator('[data-module-hierarchy-name="child"][data-module-hierarchy-path="u_orphan"]').waitFor();
  await page.locator('[data-module-hierarchy-name="child"][data-module-hierarchy-path="u_orphan"]').click();
  await page.locator('#schematicMount [data-node-id="cell:u_leaf"] .node-shape').waitFor();
  await page.locator('#schematicMount [data-node-id="cell:u_leaf"] .node-shape').click();
  const parentLink = page.locator('.hierarchy-connection-section [data-selection-target-module="top"][data-selection-target-name="orphan"]');
  await parentLink.waitFor();
  await parentLink.click();
  await page.locator('#schematicMount [data-node-id="cell:u_orphan"]').waitFor();
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Focused parent instance u_orphan"));
  assert.equal((await page.locator("#moduleHierarchyCurrent").textContent()).trim(), "top");
  assert.equal((await page.locator("#focusedRootCount").textContent()).trim(), "1");
  assert.match(await page.locator("#selectionDetails").textContent(), /u_orphan/);
  const parentViewport = await page.evaluate(() => {
    const mount = document.querySelector("#schematicMount").getBoundingClientRect();
    const node = document.querySelector('#schematicMount [data-node-id="cell:u_orphan"] .node-shape').getBoundingClientRect();
    return { mount: { left: mount.left, right: mount.right, top: mount.top, bottom: mount.bottom },
      center: { x: node.left + node.width / 2, y: node.top + node.height / 2 } };
  });
  assert.ok(parentViewport.center.x > parentViewport.mount.left && parentViewport.center.x < parentViewport.mount.right);
  assert.ok(parentViewport.center.y > parentViewport.mount.top && parentViewport.center.y < parentViewport.mount.bottom);
  await page.locator("#toggleProcessLogButton").click();
  const warningRow = page.locator("#processLogList li").filter({ hasText: "Parent net has no drawable segment" }).last();
  await warningRow.locator("summary").click();
  const warning = JSON.parse(await warningRow.locator("details[open] pre").innerText());
  assert.equal(warning.operation, "navigation.hierarchy.parent");
  assert.equal(warning.code, "hierarchy.parent-net-without-edge");
  assert.equal(warning.moduleName, "top");
  assert.equal(warning.netName, "orphan");
  assert.equal(warning.nodeId, "cell:u_orphan");
  assert.equal(warning.sessionId, "single:primary");
  assert.ok(warning.requestId && warning.jobId);
  const downloaded = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  let jsonl = "";
  for await (const chunk of await (await downloaded).createReadStream()) jsonl += chunk.toString("utf8");
  const entries = jsonl.trim().split("\n").map(JSON.parse);
  assert.deepEqual(entries.filter(entry => entry.details?.code === warning.code).map(entry => [entry.level, entry.details]),
    [["warning", warning]]);
  assert.equal(entries.some(entry => entry.details?.code === "render.mount-failed"), false);
  await page.locator("#moduleBackButton").click();
  await page.locator('#schematicMount [data-node-id="cell:u_leaf"]').waitFor();
  assert.equal((await page.locator("#moduleHierarchyCurrent").textContent()).trim(), "child @ u_orphan");
  await page.locator("#moduleForwardButton").click();
  await page.locator('#schematicMount [data-node-id="cell:u_orphan"]').waitFor();
  assert.equal((await page.locator("#moduleHierarchyCurrent").textContent()).trim(), "top");
  assert.match(await page.locator("#selectionDetails").textContent(), /u_orphan/);
  await page.locator("#moduleBackButton").click();
  await page.locator('#schematicMount [data-node-id="cell:u_leaf"]').waitFor();
  assert.equal((await page.locator("#moduleHierarchyCurrent").textContent()).trim(), "child @ u_orphan");
  const childSvg = await page.locator("#schematicMount svg").elementHandle();
  await page.locator('.hierarchy-connection-section [data-selection-target-module="top"][data-selection-target-name="orphan"]').click();
  await page.waitForFunction((oldSvg) => !oldSvg.isConnected, childSvg);
  await page.locator('#schematicMount [data-node-id="cell:u_orphan"]').waitFor();
  assert.equal((await page.locator("#moduleHierarchyCurrent").textContent()).trim(), "top");
  await page.locator("#moduleBackButton").click();
  await page.locator('#schematicMount [data-node-id="cell:u_leaf"]').waitFor();
  assert.equal((await page.locator("#moduleHierarchyCurrent").textContent()).trim(), "child @ u_orphan");
  if (!await page.locator("#navigatorPanel").isVisible()) await page.locator("#toggleNavigatorButton").click();
  await page.locator('[data-nav-tab="hierarchy"]').click();
  if (!await page.locator("#moduleHierarchyMenu").evaluate(element => element.open)) {
    await page.locator("#moduleHierarchySummary").click();
  }
  const previousSvg = await page.locator("#schematicMount svg").elementHandle();
  await page.locator('[data-module-hierarchy-name="child"][data-module-hierarchy-path="u_right"]').click();
  await page.waitForFunction((oldSvg) => !oldSvg.isConnected, previousSvg);
  await page.locator('#schematicMount [data-node-id="cell:u_leaf"] .node-shape').waitFor();
  await page.locator('#schematicMount [data-node-id="cell:u_leaf"] .node-shape').click();
  await page.locator('.hierarchy-connection-section [data-selection-target-module="top"][data-selection-target-name="n"]').click();
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent === "Focused connected object in top");
  assert.equal((await page.locator("#moduleHierarchyCurrent").textContent()).trim(), "top");
  assert.match(await page.locator("#selectionDetails").textContent(), /\bn\b/);
  assert.equal(await page.locator("#processLogList li").filter({ hasText: "Parent net has no drawable segment" }).count(), 2);
  assert.deepEqual(errors, []);
  return { workflow: "Inspector Parent link focuses a drawable endpoint and history restores the child",
    warningCode: warning.code, connectedNet: "n", browserErrors: errors.length };
}, { root, chromium, executablePath: process.env.NGB_CHROME });

console.log(JSON.stringify(result));
