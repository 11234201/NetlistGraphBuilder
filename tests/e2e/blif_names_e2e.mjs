import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const example = await readFile(new URL("../../examples/aig_mapped_names.blif", import.meta.url), "utf8");
const file = (name, contents) => ({ name, mimeType: "text/plain", buffer: Buffer.from(contents) });

async function checkSourceIdentity(page, downloadText) {
  const header = page.locator("#domainInspector .inspector-object-header");
  const result = page.locator("#searchResults .search-result-main");
  const filter = page.locator('[data-aig-filter="nameQuery"]');
  const current = page.locator('#domainNavigator tr:has([data-aig-select][aria-current="true"])');
  const load = async (name, text) => {
    await page.locator("#aigFileInput").setInputFiles(file(name, text));
    await page.waitForFunction(name => document.querySelector("#statusBar").textContent.includes("Loaded " + name), name);
  };
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const fixture = await readFile(new URL("../fixtures/aig/ci_metadata.blif", import.meta.url), "utf8");
  await load("ci_metadata.blif", fixture);
  await page.locator("#searchInput").fill("node_30");
  await result.first().click();
  const copy = header.locator("[data-aig-copy]");
  await copy.click();
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Definition name copied"));
  const source = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(source, "node_30");
  await page.locator("#levelInput").setInputFiles(file("filled.csv", "ci,newCiLv\n" + source + ",5\n"));
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("filled.csv"));
  await page.locator('[data-aig-inspector-tab="analysis"]').click();
  assert.match(await page.locator("[data-aig-ci-input]").textContent(), /Source CInode_30.*Input newCiLv5/s);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
    configurable: true, value: { async writeText() { throw new Error("Clipboard permission denied"); } }
  }));
  try { await copy.click(); }
  finally { await page.evaluate(() => { delete navigator.clipboard; }); }
  if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
  const failure = page.locator("#processLogList .level-warning").filter({ hasText: "Copy unavailable" });
  await failure.locator("summary").click();
  const warning = JSON.parse(await failure.locator("pre").innerText());
  assert.equal(warning.operation, "aig.source.copy");
  assert.equal(warning.code, "aig.source.copy.failed");
  assert.equal(warning.copyKind, "definition");
  assert.equal(warning.objectId, await header.getAttribute("data-aig-inspected-id"));
  assert.match(warning.error.stack, /Clipboard permission denied/);
  const lines = (await downloadText("#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(lines.filter(line => line.details?.operation === warning.operation).map(line => line.details), [warning]);
  await page.locator("#closeProcessLogButton").click();
  await load("mapped.blif", example);
  await page.locator('[data-aig-nav-tab="names"]').click();
  await filter.fill("neither");
  const choices = page.locator("#domainNavigator tbody tr [data-aig-select]");
  await choices.last().click();
  assert.match(await header.textContent(), /demo\/neither.*Output port.*Positive/s);
  await choices.first().click();
  assert.match(await header.textContent(), /demo\/neither.*Driver.*Positive/s);
  await page.reload();
  assert.match(await current.textContent(), /demo\/neither.*Driver/s);
  assert.match(await header.textContent(), /demo\/neither.*Driver.*Positive/s);
  await page.locator("#addAigInput").setInputFiles(file("other.blif", fixture));
  const graph = page.locator("#aigGraphSelect");
  for (const name of ["other.blif", "mapped.blif"]) {
    const id = await graph.locator("option").filter({ hasText: name }).getAttribute("value");
    await graph.selectOption(id);
    await page.waitForFunction(id => document.querySelector("#aigGraphSelect").value === id, id);
  }
  assert.match(await current.textContent(), /demo\/neither.*Driver/s);
  await filter.fill("");
  await page.locator("#searchInput").fill("demo/either");
  await result.first().click();
  assert.match(await current.textContent(), /demo\/either.*Driver/s);
  assert.match(await header.textContent(), /demo\/either.*Inverted/s);
  await page.locator("#searchInput").fill("N1");
  assert.match(await result.first().textContent(), /demo\/input_b.*Source ID/s);
  await page.locator("#searchInput").press("Enter");
  assert.match(await header.textContent(), /demo\/input_b/);
  const analysis = page.locator('[data-aig-nav-tab="analysis"]');
  const blocks = page.locator('[data-aig-analysis-category="block"]');
  const hits = page.locator("#domainNavigator [data-aig-analysis-select]");
  await load("pol.blif", ".model pol\n.inputs a b c\n.outputs out\n.names a b p\n11 0\n.names p c out\n10 1\n01 1\n.end");
  await analysis.click();
  await blocks.click();
  await hits.filter({ hasText: "XNOR2" }).click();
  assert.match(await page.locator("#domainInspector").textContent(), /out = ¬\(c ⊕ n4\).*n4 = ¬p/s);
  await load("demo.blif", await readFile(new URL("../../examples/aig_structure_demo.blif", import.meta.url), "utf8"));
  await analysis.click();
  await blocks.click();
  await hits.filter({ hasText: "XOR2 · x" }).click();
  assert.match(await page.locator("#domainInspector").textContent(), /MUX2 · y.*Boundary input/s);
  await load("phases.blif", ".model phases\n.inputs alpha7 beta7\n.outputs out9\n.names alpha7 beta7 p\n10 1\n.names alpha7 beta7 q\n01 1\n.names p q root9\n00 1\n.names root9 out9\n1 1\n.end");
  await analysis.click();
  await hits.filter({ hasText: "alpha7" }).waitFor();
  const query = page.locator("#domainNavigator [data-list-filter]");
  await query.fill("alpha7");
  assert.equal(await hits.count(), 1);
  await query.fill("root9");
  assert.equal(await hits.count(), 2);
  await blocks.click();
  await query.fill("root9");
  assert.equal(await hits.count(), 1);
}

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  async function downloadText(button) {
    const ready = page.waitForEvent("download");
    await page.locator(button).click();
    return readFile(await (await ready).path(), "utf8");
  }
  try {
    await page.goto(url);
    await page.evaluate((sample) => {
      const transfer = new DataTransfer();
      const header = "# n0 demo/input_a\n".repeat(2000);
      transfer.items.add(new File([header, "# n93 missing_signal\n", sample], "names.txt", { type: "text/plain" }));
      window.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
    }, example);
    await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Loaded names.txt"));
    for (const style of ["abc", "standard"]) {
      const control = page.locator('[data-domain-policy="viewStyle"]');
      if (await control.inputValue() !== style) {
        await control.selectOption(style);
        await page.waitForFunction(() => document.querySelector("#statusBar").textContent === "AIG view: Standard");
      }
      assert.deepEqual((await page.locator('#schematicMount [aria-label^="pi:"] .aig-node-label').allTextContents()).sort(), ["n0", "n1"]);
      assert.deepEqual((await page.locator('#schematicMount [aria-label^="po:"] .aig-node-label').allTextContents()).sort(), ["n3", "n4"]);
    }
    await page.locator("#searchInput").fill("input_a");
    const result = page.locator("#searchResults .search-result-main").filter({ hasText: "input_a" });
    assert.match(await result.textContent(), /n0 → n\d+/);
    await result.click();
    await page.locator('[data-aig-inspector-tab="source"]').click();
    assert.match(await page.locator("#domainInspector").textContent(), /Mapped names.*input_a/s);

    await page.locator('[data-aig-nav-tab="names"]').click();
    await page.locator('[data-aig-filter="nameQuery"]').fill("demo/neither");
    const rows = page.locator('#domainNavigator tbody tr');
    assert.equal(await rows.count(), 2);
    assert.match(await rows.first().textContent(), /Driver/);
    assert.match(await rows.last().textContent(), /Output port/);
    await rows.last().locator("[data-aig-select]").click();
    assert.match(await page.locator("#domainInspector").textContent(), /demo\/neither/);
    const helper = page.locator("#schematicMount [data-aig-node]").filter({
      has: page.locator("title", { hasText: "Generated for .names n4" })
    }).first();
    await page.locator("#fitButton").click();
    await helper.click();
    assert.match(await page.locator("#domainInspector").textContent(), /Generated for .names/);
    await page.locator("#fileMenu summary").click();
    const svg = await downloadText("#exportSvgButton");
    const texts = await page.evaluate((xml) => [...new DOMParser().parseFromString(xml, "image/svg+xml")
      .querySelectorAll(".aig-node-label")].map((el) => el.textContent), svg);
    assert.ok(texts.includes("n0") && texts.includes("n4"));
    assert.ok(texts.every((label) => !label.includes("demo/")));
    assert.match(svg, /input_a/);
    assert.match(svg, /Generated for .names n4/);

    await page.locator("#aigFileInput").setInputFiles(file("bad_cover.blif", ".model bad\n.inputs a b\n.outputs y\n.names a b y\nxx 1\n.end"));
    await page.locator("#processLogList .level-error").filter({ hasText: "bad_cover.blif" }).first().waitFor();
    const entry = page.locator("#processLogList .level-error").filter({ hasText: "bad_cover.blif" }).first();
    await entry.locator("summary").click();
    assert.match(await entry.locator("pre").innerText(), /blif.cover-value/);
    const badPaste = "\n\n.model paste\n.inputs a\n.outputs y\n.names a y\nx 1\n.end";
    await page.locator("#pasteAigButton").evaluate((button) => button.click());
    await page.locator("#netlistTextInput").fill(badPaste);
    await page.locator("[data-text-submit]").click();
    await page.waitForFunction(() => document.querySelector("[data-text-status]").textContent.includes("Paste failed"));
    assert.equal(await page.locator("#netlistTextInput").inputValue(), badPaste);
    await page.locator("#cancelNetlistTextButton").click();
    const lines = (await downloadText("#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse);
    const invalid = lines.filter((row) => row.details?.fileName === "bad_cover.blif" && row.details?.error?.diagnostic?.code === "blif.cover-value");
    assert.equal(invalid.length, 1);
    assert.equal(invalid[0].details.error.diagnostic.line, 5);
    assert.equal(invalid[0].details.error.diagnostic.objectId, "y");
    assert.ok(invalid[0].details.error.stack);
    const pasteFailures = lines.filter((row) => row.details?.operation === "paste-text");
    assert.equal(pasteFailures.length, 1);
    const paste = pasteFailures[0].details;
    assert.equal(paste.error.diagnostic.line, 7);
    assert.equal(paste.code, "blif.cover-value");
    assert.equal(paste.retainedPreviousView, true);
    assert.ok(paste.documentId && paste.previousDocumentId && paste.documentId !== paste.previousDocumentId);
    const warning = lines.filter((row) => row.details?.code === "blif.mapping-warnings");
    assert.equal(warning.length, 1);
    assert.equal(warning[0].details.unknownCount, 1);
    assert.equal(warning[0].level, "warning");
    assert.match(await page.locator("#schematicMount").textContent(), /input_a/);
    await checkSourceIdentity(page, downloadText);
    assert.deepEqual(errors, []);
    console.log("BLIF XOR, mapped-name search, provenance, Names navigation, SVG and diagnostic JSONL passed");
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME });
