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

  for (const [bit, load, otherLoad] of [[1, /\bu3\b/, /\bq2_reg\b/], [0, /\bq2_reg\b/, /\bu3\b/]]) {
    const net = `w12[${bit}]`;
    await clickWire(page, canvas, net);
    const netInspector = page.locator("#inspectorPanel");
    await netInspector.locator("[data-selection-label]").filter({ hasText: net }).waitFor();
    const text = await netInspector.innerText();
    assert.match(text, /\bu5\b/);
    assert.match(text, load);
    assert.doesNotMatch(text, otherLoad);
    assert.ok(await canvas.locator(`.edge.is-selected[data-net="${net}"]`).count());
    assert.equal(await canvas.locator(`.edge.is-selected[data-net="w12[${1 - bit}]"]`).count(), 0);
  }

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
