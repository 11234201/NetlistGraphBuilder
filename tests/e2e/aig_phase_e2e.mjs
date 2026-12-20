import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";
import { assertAigPhase, mappedDriverId } from "./aig_phase_checks.mjs";
import { readAigArchive } from "./aig_archive.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const demo = await readFile(new URL("../../examples/aig_mapped_names.blif", import.meta.url));

await runBrowserTest(async ({browser, url}) => {
  const page = await browser.newPage({ viewport:{width:1460,height:920}, permissions:["clipboard-read","clipboard-write"] });
  const errors = [];
  page.on("pageerror", error => errors.push(error.stack));
  page.setDefaultTimeout(9000);
  const el = selector => page.locator(selector);
  const idle = () => page.waitForFunction(() => document.querySelector("#cancelDomainImportButton").hidden);
  const graph = id => page.waitForFunction(id => document.querySelector("#aigGraphSelect").value === id, id);
  const report = action => el(`#pathReportDialog [data-path-action="${action}"]`);
  const check = async (id = "n3", use = "driver") => {
    const { graphId } = await assertAigPhase(page, id, use);
    assert.equal(graphId, "g1");
    assert.equal((await readAigArchive(page)).source.name, "mapped.blif");
  };
  try {
    await page.goto(url);
    await el("#schematicMount svg").waitFor();
    await el("#addAigInput").setInputFiles(["mapped.blif","second.blif"].map(name =>
      ({ name, mimeType:"text/plain", buffer:demo })));
    await graph("g1");
    await idle();
    if (await el("#navigatorPanel").isHidden()) await el("#toggleNavigatorButton").click();
    if (await el("#inspectorPanel").isHidden()) await el("#toggleInspectorButton").click();
    await el('[data-aig-nav-tab="objects"]').click();
    await el('[data-aig-filter="type"]').selectOption("and");
    await el('[data-aig-filter="query"]').fill("demo/neither");
    await el(".aig-object-list button").click();
    await check();
    await el('[data-aig-filter="sort"]').selectOption("fanout");
    await el(".aig-object-list button").press("Enter");
    await check();
    await el('[data-aig-nav-tab="names"]').click();
    assert.match(await el("#domainNavigator tr:has([aria-current=true])").innerText(), /n3 → n3[\s\S]*demo\/neither/);
    const nameRow = (id, name) => el("#domainNavigator tr").filter({ hasText:name }).locator(`[data-aig-select="${id}"]`);
    await nameRow(mappedDriverId,"demo/either").click();
    await check("n2");
    await nameRow("po0","demo/neither").click();
    await check("n3","output");
    await nameRow(mappedDriverId,"demo/neither").click();
    await check();
    await el("#aigViewStyle").selectOption("standard");
    await idle();
    await check();
    await el('[data-path-selection="ends"]').click();
    await el("#pathDraft").filter({hasText:"demo/neither"}).waitFor();
    await el('#pathPanel [data-path-action="apply"]').click();
    await report("tab-ends").click();
    await el("#pathReportDialog .path-object-name").filter({hasText:"demo/neither"}).click();
    await report("copy").click();
    await page.waitForFunction(async () => await navigator.clipboard.readText() === "demo/neither");
    await report("locate").click();
    await check();
    await el("#moduleBackButton").click();
    await idle();
    await check();
    await el("#aigGraphSelect").selectOption("g2");
    await graph("g2");
    await idle();
    assert.equal((await readAigArchive(page)).source.name, "second.blif");
    await el("#aigGraphSelect").selectOption("g1");
    await graph("g1");
    await idle();
    await check();
    await page.reload();
    await graph("g1");
    await check();
    if (await el("#navigatorPanel").isHidden()) await el("#toggleNavigatorButton").click();
    await el('[data-aig-nav-tab="analysis"]').click();
    await el('[data-aig-analysis-status="complete"]').first().waitFor();
    await el('[data-aig-analysis-category="block"]').click();
    const filter = el('[data-aig-filter="structureType"]');
    await filter.selectOption("mux");
    await el("#domainNavigator").getByText(/No matching MUX2/).waitFor();
    await filter.selectOption("xor");
    const result = el("#domainNavigator [data-aig-analysis-select]").first();
    for (const [width,height] of [[1366,768],[1024,540],[853,480]]) {
      await page.setViewportSize({width,height});
      if (await el("#navigatorPanel").isHidden()) await el("#toggleNavigatorButton").click();
      await result.scrollIntoViewIfNeeded();
      await page.waitForFunction(() => {
        const row = document.querySelector("#domainNavigator [data-aig-analysis-select]");
        if (!row) return false;
        const box = row.getBoundingClientRect();
        return box.height >= 40 && [2, box.height / 2, box.height - 2].every(y =>
          row.contains(document.elementFromPoint(box.left + 15, box.top + y)));
      });
      await result.click();
      if (await el("#navigatorPanel").isHidden()) await el("#toggleNavigatorButton").click();
      assert.equal(await result.getAttribute("aria-current"), "true");
      await result.press("Enter");
    }
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}, {root, chromium, executablePath:process.env.NGB_CHROME});
