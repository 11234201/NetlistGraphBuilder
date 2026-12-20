import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { sharedAigCase, sharedBlif } from "../helpers/aig_symmetry_cases.js";
import { readAigArchive } from "./aig_archive.mjs";

const crossed = sharedAigCase("cross", 16, 2);
const cross = sharedBlif(crossed);
const crossDot = ["digraph {", "edge [dir=back];", "a [shape=triangle]; b [shape=triangle]; o [shape=invtriangle];",
  ...crossed.gates.map(gate => gate.id + ";"), "o -> " + crossed.root + ";",
  ...crossed.gates.map(({ id, left, right }) => id + " -> " + left + "; " + id + " -> " + right + ";"), "}"].join("\n");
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
    assert.equal(state.normalizationVersion, 3);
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

async function checkMigration(page) {
  // v2 uses n3 for zed and n4 for alpha. In v3 the definitions switch places,
  // so the two normalized input slots of y also trade places.
  const text = [".model saved", ".inputs a b", ".outputs y", ".names a b zed", "11 1",
    ".names a b alpha", "00 1", ".names zed alpha y", "10 1", ".names zed inverse", "0 1", ".end"].join("\n");
  await page.locator("#addAigInput").setInputFiles([file("legacy.blif", text), file("slot.blif", text)]);
  await status(page, "AIG graphs: 2");
  const endpoint = id => JSON.stringify([id, "inverse", "inverse", true, "and"]);
  const manifest = await page.evaluate(() => JSON.parse(sessionStorage.getItem("ngb.aig-collection.v1")));
  const [node, edge] = manifest.records;
  const alias = { id: "inverse", label: "inverse", nodeId: "n3", inverted: true, alias: true, line: 10, column: 12 };
  node.view = { normalizationVersion: 2, selectedId: "n3", panels: { inspector: { mapping: alias } },
    focus: { viewMode: "focused", focusedRootNodeIds: ["n3"], activeFocusedRootNodeId: "n3", faninDepth: 1, fanoutDepth: 2,
      showPath: { enabled: true, starts: [endpoint("n3")], ends: ["po0"] } } };
  edge.view = { normalizationVersion: 2, selectedId: "n5:1", focus: { viewMode: "whole" } };
  // Install once, after the outgoing view's beforeunload save. The second
  // reload must use the newly persisted v3 view, not the injected snapshot.
  await page.evaluate(saved => sessionStorage.setItem("legacy-seed", JSON.stringify(saved)), manifest);
  await page.addInitScript(() => {
    const seed = sessionStorage.getItem("legacy-seed");
    if (!seed) return;
    sessionStorage.removeItem("legacy-seed");
    sessionStorage.setItem("ngb.aig-collection.v1", seed);
  });
  for (let pass = 0; pass < 2; pass++) {
    await page.reload();
    await status(page, "Loaded legacy.blif");
    const saved = await readAigArchive(page);
    assert.deepEqual([saved.graphId, saved.normalizationVersion, saved.selectedId], [node.id, 3, "n4"]);
    assert.deepEqual(saved.panels.inspector.mapping, { ...alias, nodeId: "n4" });
    assert.deepEqual(saved.focus.focusedRootNodeIds, ["n4"]);
    assert.equal(saved.focus.activeFocusedRootNodeId, "n4");
    assert.deepEqual(saved.focus.showPath.starts, [endpoint("n4")]);
    assert.deepEqual(saved.focus.showPath.ends, ["po0"]);
    const header = page.locator('[data-aig-inspected-id="n4"]');
    assert.match(await header.textContent(), /Source IDinverseAlias polarityInverted/);
    assert.equal(await page.locator('#schematicMount [data-aig-node="n4"].is-selected').count(), 1);
  }
  await page.locator("#aigGraphSelect").selectOption(edge.id);
  await status(page, "Loaded slot.blif");
  const selected = await readAigArchive(page);
  assert.deepEqual([selected.graphId, selected.normalizationVersion, selected.selectedId], [edge.id, 3, "n5:0"]);
  const path = page.locator('#schematicMount [data-aig-edge="n5:0"].is-selected');
  assert.match(await path.getAttribute("aria-label"), /n3 to n5, slot 0, inverted/);
}

async function checkLimit(page) {
  // The same 66-node topology must bypass legacy canonical search in BLIF
  // v3 while ABC DOT retains the v1 budget and its diagnostic contract.
  await page.locator("#aigFileInput").setInputFiles(file("bounded.blif", cross));
  await status(page, "Loaded bounded.blif");
  await nodes(page).first().press("Enter");
  const before = await readAigArchive(page);
  assert.ok(before.selectedId);
  assert.equal(before.normalizationVersion, 3);
  await page.locator("#aigFileInput").setInputFiles(file("over.dot", crossDot));
  await status(page, "canonical identity work budget exceeded");
  assert.equal(await nodes(page).count(), 66);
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
  assert.equal(diagnostic.file, "over.dot");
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
  for (const scenario of [checkViews, checkMigration, checkLimit]) {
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
  console.log(JSON.stringify({ status: "passed", cases: ["AIG symmetric import", "Search-first restore",
    "v2 selection, phase, path and slot migration", "BLIF v3 without canonical search", "ABC DOT identity budget diagnostics"] }));
}
