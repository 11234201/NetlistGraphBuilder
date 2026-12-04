import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const fixture = (name) => readFile(new URL(`../fixtures/multibit/${name}.v`, import.meta.url), "utf8");
const file = (name, value) => ({ name, mimeType: "text/plain", buffer: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)) });

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(url);
  const canvas = page.locator("#schematicMount"), status = page.locator("#statusBar");
  const goldenInput = page.locator("#goldenInput"), sourceInput = page.locator("#fileInput");
  const save = page.locator("#saveGoldenButton");
  async function saveCurrent() {
    for (const menu of await save.locator("xpath=ancestor::details").all()) {
      if (!await menu.evaluate((element) => element.open)) await menu.locator(":scope > summary").click();
    }
    const pending = page.waitForEvent("download");
    await save.click();
    return JSON.parse(await readFile(await (await pending).path(), "utf8"));
  }
  async function load(name, data) {
    await goldenInput.setInputFiles(file(name, data));
    await status.filter({ hasText: `Loaded Golden ${name}` }).waitFor();
  }

  const premapping = await readFile(new URL("../fixtures/multibit/01_vector_mux_cell_config.json", import.meta.url), "utf8");
  await page.locator("#cellConfigInput").setInputFiles(file("vector-mux-config.json", premapping));
  await status.filter({ hasText: "Imported Cell Config vector-mux-config.json" }).waitFor();
  await sourceInput.setInputFiles(file("vector_mux.v", await fixture("01_vector_mux")));
  await canvas.locator('[data-node-id="cell:u5"]').waitFor();
  const mux = await saveCurrent();
  const adapters = mux.nodes.filter(({ id }) => id.startsWith("bus-split:") || id.startsWith("bus-join:"));
  assert.ok(adapters.length > 0);
  const adapterIds = new Set(adapters.map(({ id }) => id));
  const legacyBoxes = { ...mux, projection: { version: 1, connectionMode: "bus" },
    layoutOptions: { ...mux.layoutOptions, display: { ...mux.layoutOptions.display,
      presentationPolicy: { gateSymbolMode: "conventional", connectionMode: "bus" } } },
    nodes: mux.nodes.map(node => adapterIds.has(node.id) ? { ...node, x: 10, y: 10, width: 200, height: 100 } : node)
  };
  await load("legacy-bus-boxes.json", legacyBoxes);
  const restoreStatus = await status.textContent();
  assert.equal(await page.locator("#gateSymbolModeSelect").inputValue(), "conventional");
  assert.equal(await page.locator("#netlistConnectionModeSelect").inputValue(), "bus");
  const restored = await saveCurrent();
  const geometryById = new Map(restored.nodes.map(({ id, ...geometry }) => [id, geometry]));
  for (const { id, width, height } of adapters) {
    assert.deepEqual([geometryById.get(id).width, geometryById.get(id).height], [width, height]);
  }
  const u5 = mux.nodes.find(({ id }) => id === "cell:u5");
  assert.deepEqual([geometryById.get(u5.id).x, geometryById.get(u5.id).y], [u5.x, u5.y]);
  if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
  const migratedBoxes = page.locator("#processLogList li").filter({ hasText: "Migrated compatible Golden coordinates" }).last();
  assert.ok(await migratedBoxes.count(), restoreStatus);
  await migratedBoxes.locator("summary").click();
  const migrationDetails = JSON.parse(await migratedBoxes.locator("pre").textContent());
  assert.equal(migrationDetails.skippedBusAdapters, adapters.length);
  assert.equal(migrationDetails.projectionVersion, 1);
  const logDownload = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const log = await readFile(await (await logDownload).path(), "utf8");
  const exportedMigration = log.trim().split("\n").map(line => JSON.parse(line)).find(entry =>
    entry.details?.code === "golden.projection-migrated" && entry.details.fileName === "legacy-bus-boxes.json");
  assert.deepEqual(exportedMigration?.details, migrationDetails);

  const legacyMux = { ...mux, version: 3, projection: undefined,
    layoutOptions: { ...mux.layoutOptions, display: { viewMode: "whole" } },
    nodes: [...mux.nodes, { id: "implicit:w12_0_", x: 15, y: 15, width: 90, height: 46 }],
    edges: [{ id: "legacy-unresolved-w12", source: "implicit:w12_0_", target: "cell:q2_reg", points: [[15, 15], [20, 15]] }] };
  await load("legacy-mux.json", legacyMux);
  assert.equal(await canvas.locator('[data-node-id="implicit:w12_0_"]').count(), 0);
  assert.equal(await canvas.locator('[data-edge-id="legacy-unresolved-w12"]').count(), 0);
  assert.ok(await canvas.locator('.edge[data-net*="w12"]').count());

  await page.evaluate(() => { window.previousGoldenSvg = document.querySelector("#schematicMount svg"); });
  const backDisabled = await page.locator("#moduleBackButton").isDisabled();
  await goldenInput.setInputFiles(file("other-source.json", { ...mux, sourceIdentity: { ...mux.sourceIdentity, fingerprint: "different-source-content" } }));
  await status.filter({ hasText: /another source/ }).waitFor();
  assert.equal(await page.evaluate(() => window.previousGoldenSvg === document.querySelector("#schematicMount svg")), true);
  assert.equal(await page.locator("#moduleBackButton").isDisabled(), backDisabled);

  await sourceInput.setInputFiles(file("huge.v", await fixture("09_huge_width")));
  await canvas.locator('.edge[data-bus-width="65536"]').first().waitFor({ state: "attached" });
  const huge = await saveCurrent();
  const legacyHuge = { ...huge, version: 3, projection: undefined, sourceIdentity: null, documentId: null,
    layoutOptions: { ...huge.layoutOptions, display: { viewMode: "whole" } }, edges: [],
    nodes: [...huge.nodes, ...Array.from({ length: 65536 }, (_, bit) => ({ id: `input:a_${bit}_`, x: 0, y: bit * 25, width: 90, height: 46 }))] };
  await load("legacy-65536.json", legacyHuge);
  assert.equal(await canvas.locator(".node").count(), 2);
  assert.equal(await canvas.locator('.edge[data-bus-width="65536"]').count(), 1);
  if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
  const migration = page.locator("#processLogList li").filter({ hasText: "Migrated compatible Golden coordinates" }).last();
  await migration.locator("summary").click();
  assert.match(await migration.locator("pre").textContent(), /golden\.projection-migrated/);
  assert.match(await migration.locator("pre").textContent(), /65536/);
  assert.deepEqual(errors, []);
  await page.close();
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });

console.log("Legacy vector MUX and 65,536-bit Golden migration, source mismatch rejection and structured migration log passed.");
