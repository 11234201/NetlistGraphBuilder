import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const sample = fileURLToPath(new URL("../../examples/aig_mapped_names.blif", import.meta.url));

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.graphvizCalls = [];
    window.Worker = new Proxy(window.Worker, { construct(target, args) {
      const worker = Reflect.construct(target, args);
      if (String(args[0]).includes("graphviz_worker.js")) {
        const send = worker.postMessage.bind(worker);
        worker.postMessage = (message) => {
          window.graphvizCalls.push(message.dot);
          if (window.failLayout) throw Object.assign(new Error("injected Whole layout timeout"), { name: "TimeoutError" });
          send(message);
        };
      }
      return worker;
    } });
  });
  const calls = () => page.evaluate(() => window.graphvizCalls.length);
  const idle = () => page.waitForFunction(() => document.querySelector("#cancelDomainImportButton").hidden);
  const indexed = page.locator("#schematicMount .search-first-empty");
  const action = (name) => page.locator(`#pathPanel [data-path-action="${name}"]`);
  try {
    await page.goto(url);
    const paste = async (id, mode, defaultDeferred) => {
      await page.locator("#fileMenu > summary").click();
      await page.locator("#aigSearchFirstInput").setChecked(defaultDeferred);
      await page.locator("#" + id).click();
      await page.locator("[data-aig-input-view]").selectOption(mode);
      await page.locator("#netlistTextInput").fill(await readFile(sample, "utf8"));
      await page.locator("[data-text-submit]").click();
      await page.locator("#netlistTextInput").waitFor({ state: "hidden" });
      await idle();
      assert.equal(await page.locator("#fileMenu > summary").evaluate(el => el === document.activeElement), true);
    };
    await paste("addAigText", "search-first", false);
    assert.equal(await calls(), 0, "Append into an empty collection respects Search-first");
    assert.ok(await indexed.isVisible());
    const graphs = page.locator("#aigGraphSelect");
    await paste("addAigText", "standard", true);
    assert.equal(await calls(), 0, "appending does not replace the active graph");
    await graphs.selectOption({ index: 1 });
    await page.locator("#schematicMount [data-aig-node]").first().waitFor();
    assert.equal(await page.locator('[data-domain-policy="viewStyle"]').inputValue(), "standard");
    await paste("addAigText", "search-first", false);
    await page.reload();
    await graphs.waitFor();
    await idle();
    const previousCalls = await calls();
    await graphs.selectOption({ index: 2 });
    await indexed.waitFor(); await idle();
    assert.equal(await calls(), previousCalls);
    assert.equal(await page.locator("#schematicMount [data-aig-node]").count(), 0);
    assert.match(await page.locator("#statusBar").innerText(), /8 nodes indexed/);
    await paste("pasteAigButton", "abc", true);
    await page.locator("#searchInput").fill("no-such-aig");
    assert.match(await page.locator(".search-empty").innerText(), /node ID.*mapped name/);
    await page.locator("#searchInput").press("Escape");
    const node = page.locator('#schematicMount [data-aig-node]').filter({ has: page.locator(".aig-node-label", { hasText: /^n0$/ }) });
    await node.click();
    assert.equal(await page.locator("#selectionSummaryButton").getAttribute("title"), "n0");
    assert.equal(await page.getByRole("button", { name: "Zoom to selection", exact: true }).count(), 1);
    const width = async () => (await node.boundingBox()).width;
    const initial = await width();
    await page.locator("#focusSelectedButton").click();
    const zoomed = await width();
    assert.ok(zoomed > initial);
    await page.locator("#fitButton").click();
    await page.keyboard.press("f");
    assert.ok(Math.abs((await width()) - zoomed) < 1);
    assert.equal(await page.locator('[data-domain-policy="viewStyle"]').inputValue(), "abc");
    assert.equal(await page.locator("#schematicMount [data-aig-node]").count(), 8);
    await page.reload();
    await page.locator("#schematicMount [data-aig-node]").first().waitFor();
    await page.evaluate(() => { window.graphvizCalls.length = 0; });
    await page.locator("#fileMenu > summary").click();
    await page.locator("#aigSearchFirstInput").check();
    await page.locator("#aigFileInput").setInputFiles(sample);
    await indexed.waitFor(); await idle();
    assert.equal(await calls(), 0);
    assert.equal(await page.locator("#exportSvgButton").isDisabled(), true);
    await page.reload(); await indexed.waitFor();
    assert.equal(await calls(), 0, "restoring the indexed workspace skips Graphviz");
    const namesTab = page.locator('[data-aig-nav-tab="names"]');
    if (!await namesTab.isVisible()) await page.locator("#toggleNavigatorButton").click();
    await namesTab.click();
    await page.locator('[data-aig-filter="nameQuery"]').fill("demo/neither");
    assert.equal(await page.locator('[data-aig-list="names"] [data-aig-select]').count(), 2);
    await page.locator('[data-aig-nav-tab="objects"]').click();
    await page.locator('[data-aig-filter="sort"]').selectOption("fanout");
    assert.equal(await calls(), 0, "browsing indexed Names and Objects never schedules a layout");
    if (await namesTab.isVisible()) await page.locator("#toggleNavigatorButton").click();

    await page.evaluate(() => { window.failLayout = true; });
    await page.locator("#wholeViewButton").click();
    await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("injected Whole layout timeout"));
    assert.ok(await indexed.isVisible());
    const download = page.waitForEvent("download");
    await page.locator("#exportProcessLogButton").evaluate((el) => el.click());
    const entries = (await readFile(await (await download).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
    const failures = entries.filter((r) => r.details?.operation === "aig.whole.layout" && r.level === "error");
    assert.equal(failures.length, 1);
    assert.equal(failures[0].details.error.name, "TimeoutError");
    assert.equal(failures[0].details.previousScope, "search-first");
    assert.ok(failures[0].details.jobId && failures[0].details.error.stack);
    await page.evaluate(() => { window.failLayout = false; });
    await page.locator("#searchInput").fill("input_a");
    await page.locator("#searchResults .search-result-main").first().click();
    await page.locator("#focusedViewButton.is-active").waitFor(); await idle();
    assert.equal(await calls(), 2);
    assert.ok((await page.locator("#schematicMount .aig-node-label").allTextContents()).includes("n0"));
    await page.locator("#clearFocusedRootsButton").evaluate((el) => el.click());
    await indexed.waitFor(); await idle();
    assert.equal(await calls(), 2, "clearing roots does not request Whole");

    await page.locator("#showPathButton").click();
    for (const [term, match, role] of [["input_a", /· pi/, "starts"], ["neither", /· po/, "ends"]]) {
      await page.locator("#pathFind").fill(term);
      await page.locator("#pathCandidates .path-row").filter({ hasText: match }).first().locator(`[data-path-action="${role}"]`).click();
    }
    await action("apply").click(); await page.locator("#pathPanel[data-enabled]").waitFor(); await idle();
    assert.match(await page.locator("#pathReportBody").innerText(), /To selected end\s+1 level\s+From start\s+0 levels/);
    const labels = await page.locator("#schematicMount .aig-node-label").allTextContents();
    assert.ok(labels.includes("n0") && labels.includes("n3") && !labels.includes("n4"));
    assert.ok(labels.includes("In · demo/input_b"), "Show Path retains the cut input boundary");
    assert.ok(!labels.some((label) => label.includes("demo/neither")));
    assert.equal(await calls(), 3);
    await page.locator('#pathReportDialog [data-path-action="close-report"]').click();
    await page.locator('#pathToolbar [data-path-action="clear"]').click(); await indexed.waitFor(); await idle();
    assert.equal(await calls(), 3, "clearing a path returns directly to the index");
    await page.keyboard.press("Escape");
    await page.locator("#wholeViewButton").click(); await page.locator("#schematicMount [data-aig-node]").first().waitFor(); await idle();
    assert.equal(await calls(), 4);
    assert.deepEqual(errors, []);
    console.log("Search-first skipped Graphviz at import and restore, recovered from timeout, and laid out only the requested scopes.");
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME });
