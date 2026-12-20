import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { sharedAigCase, sharedBlif } from "../helpers/aig_symmetry_cases.js";
import { readAigArchive } from "./aig_archive.mjs";

const cross = sharedBlif(sharedAigCase("cross", 16, 2));
const square = sharedBlif(sharedAigCase("square", 16), "reverse");
const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
const status = (page, hasText) => page.locator("#statusBar").filter({ hasText }).waitFor();
const nodes = page => page.locator("#schematicMount [data-aig-node]");

async function activateSource(page, mode) {
  await page.locator("#searchInput").fill("v0");
  await page.locator("#searchResults .search-result-main").first().click();
  await page.waitForFunction(() => document.querySelector("#cancelDomainImportButton").hidden &&
    document.querySelector("#schematicMount [data-aig-node].is-selected"));
  const state = await readAigArchive(page);
  assert.equal(state.focus.viewMode, mode);
  const { id, nodeId, inverted } = state.panels.inspector.mapping;
  assert.deepEqual([id, nodeId, inverted], ["v0", state.selectedId, false]);
  assert.equal(await page.locator("#schematicMount [data-aig-node].is-selected").getAttribute("data-aig-node"), nodeId);
  return state;
}

async function checkViews(page) {
  await page.locator("#aigFileInput").setInputFiles(file("cross.blif", cross));
  await status(page, "Loaded cross.blif");
  assert.equal(await nodes(page).count(), 66);
  assert.equal(await page.locator("#schematicMount [data-aig-edge]").count(), 127);
  const first = await activateSource(page, "whole");
  await page.locator("#fileMenu > summary").click();
  await page.locator("#aigSearchFirstInput").check();
  await page.locator("#addAigInput").setInputFiles(file("square.blif", square));
  await status(page, "AIG graphs: 2");
  assert.equal((await readAigArchive(page)).graphId, first.graphId);
  const graphs = page.locator("#aigGraphSelect");
  await graphs.selectOption({ index: 1 });
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    await status(page, /Loaded square\.blif.*146 nodes indexed.*Search-first/);
    const state = await readAigArchive(page);
    assert.equal(state.normalizationVersion, 2);
    assert.equal(state.source.text, square);
    assert.equal(state.focus.viewMode, "search-first");
    assert.equal(await nodes(page).count(), 0);
  }
  const second = await activateSource(page, "focused");
  assert.notEqual(second.graphId, first.graphId);
  for (const selected of [first, second]) {
    await graphs.selectOption(selected.graphId);
    await status(page, "Loaded " + selected.source.name);
    const state = await readAigArchive(page);
    assert.equal(state.graphId, selected.graphId);
    assert.equal(state.selectedId, selected.selectedId);
    assert.deepEqual(state.panels.inspector.mapping, selected.panels.inspector.mapping);
    assert.equal(state.focus.viewMode, selected.focus.viewMode);
  }
}

async function checkLimit(page) {
  const plain = ".model plain\n.inputs a b\n.outputs y\n.names a b y\n11 1\n.end";
  await page.locator("#aigFileInput").setInputFiles(file("plain.blif", plain));
  await status(page, "Loaded plain.blif");
  await nodes(page).first().press("Enter");
  const before = await readAigArchive(page);
  assert.ok(before.selectedId);
  await page.locator("#aigFileInput").setInputFiles(file("over.blif", cross));
  await status(page, "canonical identity work budget exceeded");
  assert.equal(await nodes(page).count(), 4);
  assert.deepEqual(await readAigArchive(page), before);
  if (!await page.locator("#processLogDrawer").isVisible()) await page.locator("#toggleProcessLogButton").click();
  const failure = page.locator("#processLogList .level-error").filter({ hasText: "canonical identity work budget exceeded" });
  await failure.locator("summary").click();
  const details = JSON.parse(await failure.locator("pre").innerText());
  assert.equal(details.operation, "aig.import");
  assert.equal(details.code, "aig.identity-budget");
  assert.equal(details.error.code, details.code);
  assert.equal(details.error.name, "AigImportError");
  assert.match(details.error.stack, /canonicalOrder|aig_normalize\.js/);
  const diagnostic = details.error.diagnostic;
  assert.equal(diagnostic.code, details.code);
  assert.equal(diagnostic.file, "over.blif");
  assert.equal(diagnostic.limit, 100);
  assert.equal(diagnostic.nodes, 66);
  assert.ok(diagnostic.work > diagnostic.limit);
  assert.ok(details.retainedPreviousView && details.previousDocumentId && details.documentId);
  assert.notEqual(details.previousDocumentId, details.documentId);
  const ready = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const lines = await readFile(await (await ready).path(), "utf8");
  const records = lines.trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(records.filter(row => row.details?.code === details.code).map(row => row.details), [details]);
  await page.locator("#closeProcessLogButton").click();
  await nodes(page).last().press("Enter");
  assert.notEqual((await readAigArchive(page)).selectedId, before.selectedId);
}

export async function checkAigSymmetry(browser, url) {
  for (const scenario of [checkViews, checkLimit]) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
    try {
      // Only the negative case loads a lower budget, including the parser Worker.
      if (scenario === checkLimit) await context.route("**/src/contracts/aig_import_limits.js", async route => {
        const response = await route.fetch();
        const body = (await response.text()).replace(/normalizationWork:\s*8000000\b/, "normalizationWork: 100");
        await route.fulfill({ response, body });
      });
      const page = await context.newPage(), errors = [];
      page.setDefaultTimeout(15000);
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(url);
      await page.locator("#schematicMount svg").waitFor();
      await scenario(page);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
  console.log(JSON.stringify({ status: "passed", cases: ["AIG symmetric import", "Search-first restore", "identity budget diagnostics"] }));
}
