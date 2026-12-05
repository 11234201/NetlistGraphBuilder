import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = await readFile(new URL("../fixtures/multibit/01_vector_mux.v", import.meta.url), "utf8");
const config = await readFile(new URL("../fixtures/multibit/01_vector_mux_cell_config.json", import.meta.url));

async function clickWire(page, canvas, net) {
  const paths = canvas.locator(`.edge[data-net="${net}"] .wire-hit-area`);
  const point = await paths.evaluateAll((elements, name) => {
    const segments = elements.map(path => ({ path, length: path.getTotalLength() })).sort((a, b) => b.length - a.length);
    for (const { path, length } of segments) {
      const transform = path.getScreenCTM();
      for (const fraction of [0.5, 0.4, 0.6, 0.25, 0.75]) {
        const { x, y } = path.getPointAtLength(length * fraction).matrixTransform(transform);
        if (document.elementFromPoint(x, y)?.closest("[data-edge-id]")?.dataset.net === name) return { x, y };
      }
    }
    return null;
  }, net);
  assert.ok(point, `${net} has a visible wire hit area`);
  await page.mouse.click(point.x, point.y);
}

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1800, height: 1000 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const upload = (name, buffer) => page.locator("#fileInput").setInputFiles({
    name, mimeType: "text/plain", buffer: Buffer.from(buffer)
  });
  const canvas = page.locator("#schematicMount");
  await page.goto(url);
  await canvas.locator("svg").waitFor();
  await page.locator("#cellConfigInput").setInputFiles({ name: "cell-config.json", mimeType: "application/json", buffer: config });
  await page.locator("#statusBar").filter({ hasText: "Imported Cell Config cell-config.json" }).waitFor();
  await upload("01_vector_mux.v", source);
  await canvas.locator('[data-node-id="cell:u5"]').waitFor();

  for (const id of ["u3", "u5"]) {
    const mux = canvas.locator(`[data-node-id="cell:${id}"]`);
    assert.equal(await mux.getAttribute("data-operator-family"), "MUX");
    assert.equal(await mux.getAttribute("data-operator-status"), "verified");
  }
  const dff = canvas.locator('[data-node-id="cell:q2_reg"]');
  assert.equal(await dff.getAttribute("data-operator-family"), "DFF");
  assert.equal(await dff.getAttribute("data-operator-status"), "unknown");
  assert.equal(await dff.locator(".gate-kind").textContent(), "DFF");
  assert.deepEqual((await dff.locator(".pin-label").allTextContents()).sort(), ["CLK", "D", "Q", "RST"]);
  assert.equal(await dff.locator(".node-meta").count(), 0);
  assert.equal(await dff.locator('[data-pin="next_state"] title').textContent(), "next_state");
  for (const name of ["w12[1:0]", "w10[1:0]"]) assert.ok((await canvas.locator(".wire-label").allTextContents()).includes(name));
  for (const name of ["w12[0]", "w12[1]", "w10[0]", "w10[1]"]) {
    await canvas.locator(`[data-net="${name}"]`).first().waitFor({ state: "attached" });
  }
  assert.equal(await canvas.locator('[data-kind="implicit"]').count(), 0);
  const split = canvas.locator(`[data-node-id='bus-split:${JSON.stringify(["cell:u5", "Y"])}']`);
  const join = canvas.locator(`[data-node-id='bus-join:${JSON.stringify(["cell:u3", "B"])}']`);
  await split.locator("path.node-shape").waitFor({ state: "attached" });
  await join.locator("path.node-shape").waitFor({ state: "attached" });
  assert.deepEqual(await split.locator(".bus-tap-label").allTextContents(), ["[1]", "[0]"]);
  assert.deepEqual(await join.locator("[data-tap-pin] title").allTextContents(), ["w12[1]", "sig"]);
  const joinBox = join.locator(".bus-adapter-hit");
  const right = Number(await joinBox.getAttribute("x")) + Number(await joinBox.getAttribute("width"));
  const input = canvas.locator('[data-node-id="cell:u3"] .pin-dot[data-pin="B"]');
  const gap = Number(await input.getAttribute("cx")) - right;
  assert.ok(gap > 0 && gap <= 24, `u3.B has a short Join lead (${gap}px)`);
  const navigator = page.locator("#toggleNavigatorButton");
  if (await navigator.getAttribute("aria-expanded") === "true") await navigator.click();
  await page.locator("#fitButton").click();
  await canvas.locator('[data-node-id="cell:u5"] .node-shape').first().click();
  const inspector = await page.locator("#inspectorPanel").innerText();
  assert.match(inspector, /u5/);
  assert.match(inspector, /w12\[0\]/);
  assert.match(inspector, /w12\[1\]/);
  if (process.env.NGB_BUS_TAP_SCREENSHOT) {
    await page.mouse.move(8, 8);
    await page.screenshot({ path: process.env.NGB_BUS_TAP_SCREENSHOT, animations: "disabled" });
  }

  async function checkBitSelection(bit, load, otherLoad, mount = canvas) {
    const net = `w12[${bit}]`;
    const netInspector = page.locator("#inspectorPanel");
    await netInspector.locator("[data-selection-label]").filter({ hasText: net }).waitFor({ timeout: 5000 });
    const text = await netInspector.innerText();
    assert.match(text, /\bu5\b/);
    assert.match(text, load);
    assert.doesNotMatch(text, otherLoad);
    assert.ok(await mount.locator(`.edge.is-selected[data-net="${net}"]`).count());
    assert.equal(await mount.locator(`.edge.is-selected[data-net="w12[${1 - bit}]"]`).count(), 0);
  }

  for (const [bit, load, otherLoad] of [[1, /\bu3\b/, /\bq2_reg\b/], [0, /\bq2_reg\b/, /\bu3\b/]]) {
    await split.getByText(`[${bit}]`, { exact: true }).click({ timeout: 5000 });
    await checkBitSelection(bit, load, otherLoad);
    await canvas.locator('[data-node-id="cell:u5"] .node-shape').first().click();
    await clickWire(page, canvas, `w12[${bit}]`);
    await checkBitSelection(bit, load, otherLoad);
  }

  const joinLead = await join.locator('[data-tap-pin="1"] .bus-adapter-lead').evaluate(line => {
    const point = line.getPointAtLength(line.getTotalLength() / 2).matrixTransform(line.getScreenCTM());
    return { x: point.x, y: point.y };
  });
  await page.mouse.click(joinLead.x, joinLead.y);
  await checkBitSelection(1, /\bu3\b/, /\bq2_reg\b/);

  await clickWire(page, canvas, "w12[1:0]");
  const busInspector = page.locator("#inspectorPanel");
  await busInspector.locator("[data-selection-label]").filter({ hasText: "w12[1:0]" }).waitFor();
  assert.match(await busInspector.innerText(), /\bu3\b/);
  assert.match(await busInspector.innerText(), /\bq2_reg\b/);
  assert.equal(await busInspector.locator("[data-route-net]").count(), 0);

  const path = page.locator("#pathPanel");
  await page.locator("#showPathButton").click();
  await path.waitFor();
  await page.locator("#pathFind").fill("w12[1]");
  await page.locator("#pathCandidates .path-row").filter({ hasText: "w12[1]" }).first().waitFor();
  await page.locator("#showPathButton").click();

  await page.locator("#addDesignInput").setInputFiles({
    name: "mux-peer.v", mimeType: "text/plain", buffer: Buffer.from(source.replace("module top", "module peer"))
  });
  await page.locator("#statusBar").filter({ hasText: /Loaded .*2 module\(s\)/ }).waitFor();
  await page.locator("#compareButton").click();
  const left = page.locator("#leftSchematicMount");
  const leftSplit = left.locator(`[data-node-id='bus-split:${JSON.stringify(["cell:u5", "Y"])}']`);
  await leftSplit.getByText("[0]", { exact: true }).waitFor();
  await page.locator("#fitButton").click();
  await leftSplit.getByText("[0]", { exact: true }).click({ timeout: 5000 });
  await checkBitSelection(0, /\bq2_reg\b/, /\bu3\b/, left);
  await page.locator("#compareButton").click();
  await page.locator("#compareMount").waitFor({ state: "hidden" });

  await upload("overlapping-taps.v", `
    module sliced(input [3:0] a,b,input s,output [1:0] x,y,z,q);
      wire [3:0] w;
      OP_MUX u(.A(a),.B(b),.S(s),.Y(w));
      OP_BUF h(.A(w[3:2]),.Y(x)); OP_BUF m(.A(w[2:1]),.Y(y));
      OP_BUF l0(.A(w[1:0]),.Y(z)); OP_BUF l1(.A(w[1:0]),.Y(q));
    endmodule
  `);
  const rangeSplit = canvas.locator("[data-node-id^='bus-split:']");
  const rangeTap = rangeSplit.getByText("[3:2]", { exact: true });
  await rangeTap.waitFor({ timeout: 5000 });
  await page.locator("#fitButton").click();
  await rangeTap.click({ timeout: 5000 });
  await busInspector.locator("[data-selection-label]").filter({ hasText: "w[3:2]" }).waitFor({ timeout: 5000 });
  assert.match(await busInspector.innerText(), /\bh\b/);
  assert.match(await busInspector.innerText(), /\bm\b/);
  assert.doesNotMatch(await busInspector.innerText(), /\bl[01]\b/);
  await clickWire(page, canvas, "w[3:0]");
  await busInspector.locator("[data-selection-label]").filter({ hasText: "w[3:0]" }).waitFor({ timeout: 5000 });
  assert.match(await busInspector.innerText(), /\bl0\b/);
  assert.match(await busInspector.innerText(), /\bl1\b/);

  await page.locator("#toggleProcessLogButton").click();
  await page.locator("#clearProcessLogButton").click();
  const withMissingDriver = source.replace(/^ +OP_MUX u5 .*;\r?\n/m, "");
  await upload("missing-vector-driver.v", withMissingDriver);
  const warning = page.locator("#processLogList li.level-warning").filter({ hasText: "connection warning(s)" }).last();
  await warning.locator("summary").click();
  const detail = JSON.parse(await warning.locator("details[open] pre").innerText());
  assert.equal(detail.operation, "netlist.connections.resolve");
  assert.equal(detail.code, "netlist.connections-partial");
  assert.equal(detail.moduleName, "top");
  assert.equal(detail.view, "single");
  assert.ok(detail.documentId);
  assert.ok(Number.isInteger(detail.requestId));
  const missing = detail.diagnostics.filter(({ code }) => code === "net-unresolved-driver");
  assert.deepEqual(missing.map(({ net }) => net).sort(), ["w12[0]", "w12[1]"]);
  assert.ok(missing.every(({ span }) => span?.line > 0));
  const downloaded = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const records = (await readFile(await (await downloaded).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(records.filter((entry) => entry.details?.code === "netlist.connections-partial").map((entry) => entry.details), [detail]);
  assert.deepEqual(errors, []);
  await page.close();
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });

console.log("Vector MUX taps, terminal Join, per-bit Inspector, Show Path candidates, and partial-connection JSONL passed.");
