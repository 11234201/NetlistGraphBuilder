import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { readAigArchive } from "./aig_archive.mjs";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const demo = await readFile(new URL("../../examples/aig_mapped_names.blif", import.meta.url), "utf8");
const shortNames = ".model m\n.inputs data42 ctrl42\n.outputs out42\n.names data42 ctrl42 out42\n11 1\n.end";

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1600, height: 980 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function(...args) {
      if (args[0]?.dot && window.holdLayout) {
        window.holdLayout = false;
        window.releaseLayout = () => send.apply(this, args);
        return;
      }
      return send.apply(this, args);
    };
  });
  const el = selector => page.locator(selector);
  const idle = () => page.waitForFunction(() => document.getElementById("cancelDomainImportButton").hidden);
  const archive = () => readAigArchive(page);
  const file = async (text, input = "#aigFileInput") => {
    await el(input).setInputFiles({ name: "same.blif", mimeType: "text/plain", buffer: Buffer.from(text) });
    await idle();
  };
  async function add(name) {
    await el("#searchInput").fill(name);
    const match = el("#searchResults .search-result").filter({ hasText: name }).first();
    await match.locator("[data-search-actions]").click();
    await match.locator(".search-result-add").click();
    await idle();
    await page.keyboard.press("Escape");
  }
  async function switchGraph(index) {
    await el("#aigGraphSelect").selectOption({ index });
    await idle();
    assert.equal(await el("#aigGraphSelect").evaluate(input => input.selectedIndex), index);
  }
  try {
    await page.goto(url);
    await file(shortNames);
    await add("data42");
    await add("ctrl42");
    const roots = (await archive()).focus.focusedRootNodeIds;
    assert.equal(roots.length, 2);
    await el("#focusedRootsMenu > summary").click();
    const filter = el("#focusedRootsFilter");
    await filter.fill("ctrl42");
    assert.equal(await el("[data-focused-root-activate]").count(), 1);
    const control = page.getByRole("button", { name: /Remove ctrl42.*Focused roots/ });
    const id = await control.getAttribute("data-focused-root-remove");
    await control.click(); await idle();
    assert.deepEqual((await archive()).focus.focusedRootNodeIds, roots.filter(root => root !== id));
    await page.keyboard.press("Escape");
    await el("#moduleBackButton").click(); await idle();
    const a = await archive();
    assert.deepEqual(a.focus.focusedRootNodeIds, roots);
    await el("#fileMenu > summary").click();
    await el("#aigSearchFirstInput").check();
    await el("#fileMenu > summary").click();
    await file(demo, "#addAigInput");
    await switchGraph(1);
    await el("#schematicMount .search-first-empty").waitFor();
    assert.ok(await el("#moduleBackButton").isDisabled());
    await el("#showPathButton").click();
    for (const [term, kind, role] of [["input_a", /· pi/, "starts"], ["neither", /· po/, "ends"]]) {
      await el("#pathFind").fill(term);
      await el("#pathCandidates .path-row").filter({ hasText: kind }).first()
        .locator('[data-path-action="' + role + '"]').click();
    }
    const apply = el('#pathPanel [data-path-action="apply"]');
    const hold = async () => {
      await page.evaluate(() => { window.holdLayout = true; window.releaseLayout = null; });
      await apply.click();
      await page.waitForFunction(() => Boolean(window.releaseLayout));
    };
    await hold();
    await el("#aigViewStyle").selectOption("standard"); await idle();
    await page.evaluate(() => window.releaseLayout());
    assert.ok(!(await archive()).focus.showPath);
    assert.equal((await archive()).presentationPolicy.viewStyle, "standard");
    assert.ok(await el("#moduleBackButton").isDisabled());
    assert.equal(await el("#schematicMount [data-aig-node]").count(), 0);
    await hold();
    await page.keyboard.press("Escape"); await idle();
    assert.ok(!(await archive()).focus.showPath);
    await apply.click();
    await el("#pathReportDialog[open]").waitFor();
    await page.keyboard.press("Escape");
    const b = await archive();
    assert.equal(b.focus.showPath.enabled, true);
    assert.equal(await el("#schematicMount [data-aig-node]").count(), 4);
    assert.ok(await el("#moduleBackButton").isEnabled());
    await switchGraph(0);
    assert.deepEqual((await archive()).focus, a.focus);
    assert.deepEqual((await archive()).viewport, a.viewport);
    await el("#moduleForwardButton").click(); await idle();
    assert.deepEqual((await archive()).focus.focusedRootNodeIds, roots.filter(root => root !== id));
    await switchGraph(1);
    assert.deepEqual((await archive()).focus, b.focus);
    await el("#moduleBackButton").click(); await idle();
    assert.ok(!(await archive()).focus.showPath);
    assert.ok(await el("#moduleBackButton").isDisabled());
    await el("#moduleForwardButton").click(); await idle();
    assert.deepEqual((await archive()).focus, b.focus);
    await file(demo);
    assert.ok(await el("#moduleBackButton").isDisabled());
    assert.ok(await el("#moduleForwardButton").isDisabled());
    assert.deepEqual(errors, []);
    console.log("AIG root identity, cancellation, query retry and independent navigation history passed.");
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME });
