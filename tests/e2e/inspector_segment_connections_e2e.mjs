import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));

const expressions = `module top(input [3:0] a,b,output [7:0] y);
  assign y[7:4]=a+b;
  assign y[3:0]=a*b;
endmodule`;
const extension = `module compare_out(input [3:0] a,b,output [7:0] y,output [6:0] z);
  assign y=a<b;
  BUF tap(.A(y[7:1]),.Y(z));
endmodule`;
const overlap = `module overlap(input [0:3] a,output [1:0] hi,lo,again);
  OP_BUF h(.A(a[0:1]),.Y(hi));
  OP_BUF l(.A(a[1:2]),.Y(lo));
  OP_BUF l2(.A(a[1:2]),.Y(again));
endmodule`;

async function loadDesign(page, mount, source, selector) {
  await page.locator("#fileInput").setInputFiles({
    name: "segments.v", mimeType: "text/plain", buffer: Buffer.from(source)
  });
  await mount.locator(selector).first().waitFor({ state: "attached" });
  await page.locator("#fitButton").click();
}

async function assertSelectedNode(mount, targetId) {
  assert.deepEqual(await mount.locator(".node.is-selected").evaluateAll(nodes =>
    nodes.map(node => node.dataset.nodeId)), [targetId]);
}

async function checkJoin(page, mount, panel) {
  const trunk = '.edge[data-net^="bus-join:"]';
  await loadDesign(page, mount, expressions, trunk);
  const summary = page.locator("#selectionDetails [data-inspector-summary]");
  const connections = panel.locator('[data-inspection-list="connections"]');
  const drivers = panel.locator("[data-expression-drivers]");
  const selectTrunk = async () => {
    // Straight SVG segments can have a zero-height bounding box.
    await mount.locator(trunk).first().dispatchEvent("pointerdown", { button: 0 });
    assert.equal(await summary.locator("[data-selection-label]").innerText(), "y[7:0]");
  };
  await selectTrunk();
  const readStats = () => summary.locator("dt").evaluateAll(keys =>
    Object.fromEntries(keys.map(key => [key.innerText, key.nextElementSibling.innerText])));
  const counts = await readStats();
  assert.equal(counts["Display sources"], "1");
  assert.equal(counts["Display sinks"], "1");
  assert.equal(counts["Expression drivers"], "2");
  for (const key of ["Driver", "Drivers", "Loads"]) assert.ok(!Object.hasOwn(counts, key));
  assert.equal(await connections.locator("tbody > tr").count(), 2);
  assert.equal(await connections.getByText("Display source", { exact: true }).count(), 1);
  assert.equal(await connections.getByText("Display sink", { exact: true }).count(), 1);
  assert.equal(await connections.locator('[data-selection-target-id^="bus-join:"]').count(), 1);
  assert.equal(await connections.locator('[data-selection-target-id^="bus-port:"]').count(), 1);
  assert.equal(await connections.locator('[data-selection-target-id^="cell:"]').count(), 0);
  assert.equal(await panel.locator("[data-route-net]").count(), 0);
  assert.equal(await drivers.locator('[data-selection-target-id^="cell:"]').count(), 2);

  const targets = new Set();
  for (const [name, expression] of [["y[7:4]", "a + b"], ["y[3:0]", "a * b"]]) {
    await selectTrunk();
    const row = drivers.locator("tbody > tr").filter({ has: page.locator(`[data-selection-target-name="${name}"]`) });
    const driver = row.locator('[data-selection-target-id^="cell:"]');
    const target = await driver.getAttribute("data-selection-target-id");
    targets.add(target);
    await driver.click();
    await assertSelectedNode(mount, target);
    assert.equal(await summary.locator("[data-selection-label]").innerText(), name);

    // Check the actual branch independently, without using the trunk's projection.
    await mount.locator(`.edge[data-net="${name}"]`).first().dispatchEvent("pointerdown", { button: 0 });
    assert.equal(await summary.locator("[data-selection-label]").innerText(), name);
    const branchCounts = await readStats();
    assert.equal(branchCounts.Drivers, "1");
    assert.equal(branchCounts.Loads, "1");
    const branch = connections.locator('[data-selection-target-id^="cell:"]');
    assert.equal(await branch.count(), 1);
    assert.equal(await branch.getAttribute("data-selection-target-id"), target);
    await page.locator('[data-inspector-tab="attributes"]').click();
    await page.locator("#selectionDetails").getByText(expression, { exact: true })
      .and(page.locator("code:visible")).waitFor();
    await page.locator('[data-inspector-tab="connections"]').click();
  }
  assert.equal(targets.size, 2);
}

async function checkExtension(page, mount, panel) {
  await loadDesign(page, mount, extension, '[data-node-id="cell:tap"]');
  const connections = panel.locator('[data-inspection-list="connections"]');
  await mount.locator('.edge[data-net="y[0]"]').first().dispatchEvent("pointerdown", { button: 0 });
  const result = await connections.locator('[data-selection-target-id^="cell:"]').getAttribute("data-selection-target-id");
  assert.notEqual(result, "cell:tap");
  for (const bit of [1, 7]) {
    const name = `y[${bit}]`;
    await mount.locator(`.edge[data-net="${name}"]`).first().dispatchEvent("pointerdown", { button: 0 });
    assert.equal(await page.locator("#selectionDetails [data-selection-label]").innerText(), name);
    assert.equal(await connections.locator('[data-selection-target-id^="constant:"]').count(), 1);
    assert.equal(await panel.locator(`[data-selection-target-id="${result}"]`).count(), 0);
    assert.equal(await panel.locator("[data-expression-drivers]").count(), 0);
  }
  await mount.locator('.edge[data-net^="bus-join:"][data-net*="cell:tap"]').first()
    .dispatchEvent("pointerdown", { button: 0 });
  assert.equal(await panel.locator("[data-expression-drivers]").count(), 0);
  assert.equal(await panel.locator(`[data-selection-target-id="${result}"]`).count(), 0);
}

async function checkSplit(page, mount, panel) {
  const split = '[data-node-id^="bus-split:"]';
  await loadDesign(page, mount, overlap, '[data-node-id="cell:l2"]');
  const mapping = panel.locator('[data-bus-mapping="split"]');
  const row = mapping.locator("tbody > tr").filter({ has: page.locator('[data-selection-target-name="a[2]"]') });
  const targets = new Set();
  for (const instance of ["l", "l2"]) {
    await mount.locator(split).locator(".node-shape").first().dispatchEvent("pointerdown", { button: 0 });
    assert.equal(await row.locator('[data-selection-target-id^="bus-join:"]').count(), 2);
    const name = `${instance}.A · Join.2`;
    const link = row.getByRole("button", { name, exact: true });
    assert.equal(await link.innerText(), name);
    assert.equal(await link.getAttribute("title"), `Locate ${name}`);
    const target = await link.getAttribute("data-selection-target-id");
    targets.add(target);
    await link.click();
    await assertSelectedNode(mount, target);
    const receiver = panel.locator('[data-bus-mapping="join"] [data-selection-target-id^="cell:"]');
    assert.equal(await receiver.getAttribute("data-selection-target-id"), `cell:${instance}`);
    assert.equal(await receiver.innerText(), `${instance}.A`);
  }
  assert.equal(targets.size, 2);
}

const result = await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.stack));
  const entry = new URL(url);
  entry.searchParams.set("renderer", "svg");
  await page.goto(entry.href);
  const mount = page.locator("#schematicMount");
  const panel = page.locator("#selectionDetails [data-object-connections]");
  await mount.locator("svg").waitFor();
  await checkJoin(page, mount, panel);
  await checkExtension(page, mount, panel);
  await checkSplit(page, mount, panel);
  assert.deepEqual(errors, []);
  return { displayEndpoints: 2, expressionDrivers: 2, paddingBits: [1, 7], splitReceivers: ["l.A", "l2.A"] };
}, { root, chromium, executablePath: process.env.NGB_CHROME || process.env.NGB_BROWSER_PATH });

console.log(JSON.stringify(result));
