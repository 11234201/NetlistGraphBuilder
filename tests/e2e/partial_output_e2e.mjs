import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = await readFile(new URL("../fixtures/multibit/partial_output_via_wire.v", import.meta.url), "utf8");
const [top, child] = source.split("module child");
const peer = top.replace("module top", "module peer").replace("assign y[7:0]", "assign y[15:8]");

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1680, height: 980 }, acceptDownloads: true });
  page.setDefaultTimeout(12000);
  const errors = [], workers = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("worker", worker => workers.push(worker.url()));
  const single = page.locator("#schematicMount");
  const port = single.locator('.node[data-kind="output"][data-label="y [7:0]"]');
  const bit = '.node[data-kind="implicit"][data-label="y[11]"]';
  const details = page.locator("#selectionDetails");
  const button = id => page.locator("#" + id).evaluate(element => element.click());
  const follow = async mount => {
    await mount.locator('.node[data-kind="output"] .node-shape').first().click();
    await details.locator('[data-inspector-tab="connections"]').click();
    await details.locator('[data-object-connections] [data-selection-target-name="y[11]"]').first().click();
    await mount.locator(bit).waitFor();
    assert.equal(await mount.locator('[data-kind="implicit"]').count(), 1);
  };
  const entry = new URL(url);
  entry.searchParams.set("renderer", "svg");
  try {
    await page.goto(entry.href);
    await single.locator("svg").waitFor();
    await page.locator("#fileInput").setInputFiles({ name: "partial.v", mimeType: "text/plain",
      buffer: Buffer.from(top + peer + "module child" + child) });
    await port.waitFor();
    assert.equal(await single.locator('[data-kind="implicit"], [data-node-id^="bus-join:"]').count(), 0);
    assert.equal(await single.locator('[data-node-id^="bus-split:"]').count(), 1);
    assert.match(await port.locator("title").first().textContent(), /declared 16 bits.*visible \[7:0\].*undriven \[15:8\]/);
    await button("fitButton");
    await follow(single);
    await button("wholeViewButton");
    await port.waitFor();
    assert.equal(await single.locator(".edge.is-selected").count(), 0);
    await page.locator("#searchInput").fill("y[11]");
    const hit = page.locator("#searchResults .search-result")
      .filter({ has: page.locator(".search-result-context", { hasText: / \/ top$/ }) });
    await hit.locator("[data-search-index]").click();
    await single.locator(bit).waitFor();
    await button("moduleBackButton");
    await port.waitFor();
    await button("moduleForwardButton");
    await single.locator(bit).waitFor();
    await button("wholeViewButton");
    await port.waitFor();

    const mode = page.locator("#netlistConnectionModeSelect");
    await mode.selectOption("bits", { force: true });
    await single.locator('.node[data-kind="output"][data-label="y[0]"]').waitFor();
    assert.equal(await single.locator('.node[data-kind="output"]').count(), 8);
    assert.equal(await single.locator('.node[data-kind="implicit"]').count(), 0);
    await mode.selectOption("bus", { force: true });
    await port.waitFor();
    await button("fitButton");
    const bounds = await port.locator(".node-shape").first().boundingBox();
    const renderer = page.locator("#rendererSelect");
    await renderer.selectOption("canvas", { force: true });
    await single.locator(".schematic-canvas-base").waitFor();
    await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    await details.locator('[data-inspector-tab="attributes"]').click();
    await details.locator("[data-object-attributes]").filter({ hasText: "Undriven" }).waitFor();
    await renderer.selectOption("svg", { force: true });
    await port.waitFor();
    const exporting = page.waitForEvent("download");
    await button("exportSvgButton");
    const svg = await readFile(await (await exporting).path(), "utf8");
    assert.match(svg, /port-undriven-hint/);
    assert.doesNotMatch(svg, /data-kind="implicit"/);
    const saving = page.waitForEvent("download");
    await button("saveGoldenButton");
    const saved = JSON.parse(await readFile(await (await saving).path(), "utf8"));
    const output = saved.nodes.find(node => node.kind === "output");
    const measured = output.width;
    saved.projection.version = 13;
    output.width += 150;
    output.label = "y [15:0]";
    saved.nodes.push({ id: "implicit:y_11_", kind: "implicit", x: 7, y: 17, width: 45, height: 20 });
    await page.locator("#goldenInput").setInputFiles({ name: "partial-v13.json", mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(saved)) });
    await page.locator("#statusBar").filter({ hasText: "Loaded Golden partial-v13.json" }).waitFor();
    const resaving = page.waitForEvent("download");
    await button("saveGoldenButton");
    const restored = JSON.parse(await readFile(await (await resaving).path(), "utf8"));
    assert.deepEqual(restored.nodes.find(node => node.kind === "output"), { ...output, label: "y [7:0]", width: measured });
    assert.equal(restored.nodes.some(node => node.kind === "implicit"), false);
    await button("compareButton");
    const left = page.locator("#leftSchematicMount"), right = page.locator("#rightSchematicMount");
    await left.locator('[data-label="y [7:0]"]').waitFor();
    await right.locator('[data-label="y [15:8]"]').waitFor();
    await button("fitButton");
    await follow(left);
    assert.equal(await right.locator('[data-kind="implicit"]').count(), 0);
    assert.ok(workers.some(name => name.includes("workspace_compute_controller.js")), "expected a real workspace worker");
    assert.deepEqual(errors, []);
  } catch (error) {
    console.error(await page.locator("#statusBar").textContent(), errors);
    throw error;
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });

console.log("Partial port, Focused reveal, history, SVG, Golden migration and opposite Compare slices passed.");
