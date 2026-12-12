import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const artifacts = process.env.NGB_UI_ARTIFACT_DIR || join(root, "dc_runs", `readability-${Date.now()}`);

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(12000);
  const el = selector => page.locator(selector);
  const click = selector => el(selector).first().click();
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))));
  const capture = async name => {
    await settle();
    await page.screenshot({ path: join(artifacts, `${name}.png`) });
  };
  const measure = async () => {
    await settle();
    return page.locator(".compare-side").evaluateAll(panes => panes.map(pane => {
      const label = pane.querySelector(".port-label");
      const size = parseFloat(getComputedStyle(label).fontSize) * label.getScreenCTM().a;
      return { size, percent: parseInt(pane.querySelector(".compare-scale")?.textContent) };
    }));
  };
  const checkFrame = async () => {
    await settle();
    const geometry = await page.evaluate(() => {
      const control = document.querySelector("#helpButton");
      const r = control.getBoundingClientRect();
      return { viewport: innerWidth, page: document.documentElement.scrollWidth,
        help: control.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) };
    });
    assert.equal(geometry.page, geometry.viewport);
    assert.ok(geometry.help);
  };
  try {
    await page.goto(url);
    await el("#schematicMount svg").waitFor();
    await click("#schematicMount [data-kind=cell] .node-shape");
    await capture("single");
    await click("#compareButton");
    await el("#rightSchematicMount svg").waitFor();
    await click("#fitButton");
    await capture("split");
    const split = await measure();
    assert.match(await el("#compareFitHint").innerText(), /Top \/ Bottom.*\+\d+%/);
    await click("#leftSchematicMount [data-kind=cell] .node-shape");
    await el("#rightSchematicMount").click({ position: { x: 8, y: 8 } });
    assert.equal(await el("#inspectorScope").innerText(), "A");
    assert.equal(await el("#focusedViewButton").isDisabled(), true);
    await el("#leftSchematicMount").click({ position: { x: 8, y: 8 } });
    assert.equal(await el("#focusedViewButton").isEnabled(), true);
    await el("#compareLayoutSelect").selectOption("vertical");
    await el("#compareMount.is-vertical").waitFor();
    await settle();
    await click("#fitButton");
    await capture("stacked");
    const stacked = await measure();
    assert.ok(await el("#compareFitHint").isHidden());
    console.log("Fit", JSON.stringify({ split, stacked }));
    assert.ok(Math.min(...stacked.map(r => r.size)) > Math.min(...split.map(r => r.size)));
    assert.ok([...split, ...stacked].every(r => r.percent > 0));
    for (const { size, percent } of [...split, ...stacked]) assert.equal(percent, Math.round(size / 11 * 100));
    await click("#compareButton");
    await el("#schematicMount svg").waitFor();
    await click("#showPathButton");
    await el("#pathAcrossHierarchy").waitFor();
    const option = el("#pathHierarchyOption");
    assert.ok((await option.boundingBox()).height <= 32);
    await option.click();
    assert.ok(await el("#pathAcrossHierarchy").isChecked());
    await el("#pathAcrossHierarchy").press("Space");
    assert.equal(await el("#pathAcrossHierarchy").isChecked(), false);
    await page.keyboard.press("Escape");
    await el("#searchInput").fill("u_join");
    await el("#searchInput").press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.id), "searchClearButton");
    await page.keyboard.press("Escape");
    assert.ok(await el("#searchResults").isHidden());
    assert.equal(await el("#searchInput").inputValue(), "u_join");
    assert.equal(await page.evaluate(() => document.activeElement.id), "searchInput");
    await click("#searchClearButton");
    assert.equal(await el("#searchInput").evaluate(input => input === document.activeElement), true);
    await click("#fileMenu > summary");
    await click("#pasteAigButton");
    await el("#netlistTextInput").waitFor();
    await page.keyboard.press("Escape");
    assert.equal(await el("#fileMenu > summary").evaluate(summary => summary === document.activeElement), true);

    const data = await readFile(new URL("../../examples/aig_mapped_names.blif", import.meta.url));
    await el("#aigFileInput").setInputFiles({ name: "aig_mapped_names.blif", mimeType: "text/plain", buffer: data });
    await el("#schematicMount [data-aig-node]").first().waitFor();
    await click("#schematicMount .aig-node");
    await el('#domainInspector [aria-label="AIG connections"]').waitFor();
    await capture("aig");
    const sticky = await el("#domainInspector").evaluate(panel => {
      const content = panel.querySelector("[data-aig-inspector-content]");
      content.style.minHeight = "1200px";
      panel.scrollTop = 320;
      const context = panel.querySelector(".aig-inspector-context").getBoundingClientRect();
      const viewport = panel.getBoundingClientRect();
      const kept = panel.scrollTop > 0 && context.top >= viewport.top && context.bottom <= viewport.bottom;
      panel.scrollTop = 0;
      content.style.removeProperty("min-height");
      return kept;
    });
    assert.ok(sticky, "AIG summary and tabs remain visible while scrolling connections");
    const longName = "W".repeat(115) + ".blif";
    await el("#addAigInput").setInputFiles({ name: longName, mimeType: "text/plain", buffer: data });
    await el("#aigGraphSelect").waitFor();
    await el("#aigGraphSelect").selectOption({ index: 1 });
    await page.waitForFunction(name => document.querySelector("#statusBar").textContent.includes(name), longName);
    for (const width of [760, 1024, 1279, 1280, 1440, 1599, 1600, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await checkFrame();
    }
    await el("#navigatorResizeHandle").press("ArrowLeft");
    await el("#navigatorResizeHandle").press("ArrowLeft");
    await settle();
    const nav = await el("#domainNavigator").boundingBox();
    const names = await el('[data-aig-nav-tab="names"]').boundingBox();
    assert.ok(names.x + names.width <= nav.x + nav.width);
    await click('[data-aig-nav-tab="names"]');
    await capture("long");
    await page.reload();
    await el("#aigGraphSelect").waitFor();
    await checkFrame();
    assert.ok((await el("#aigGraphSelect").getAttribute("title")).includes(longName));
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });
