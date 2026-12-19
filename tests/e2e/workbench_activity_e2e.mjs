import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));

// Keep a Whole large enough to exercise progressive SVG even on a layout cache hit.
function makeModule(name, size) {
  const indexes = Array.from({ length: size }, (_, i) => i);
  return `module ${name}(${indexes.map(i => `input a${i}, output y${i}`).join(", ")});
    ${indexes.map(i => `BUF ${name}_gate${i}(.A(a${i}), .Y(y${i}));`).join("\n")}
  endmodule`;
}
const source = [makeModule("top", 120), makeModule("peer", 112), makeModule("other", 110)].join("\n");

function installDelays() {
  const state = window.activityTest = { hold: false, fail: false, workers: [], frames: new Map() };
  window.Worker = new Proxy(window.Worker, { construct(target, args) {
    const worker = Reflect.construct(target, args);
    if (!/workspace_compute_controller\.js|(native_layout|elk|graphviz|parse)_worker\.js/.test(String(args[0]))) return worker;
    const post = worker.postMessage.bind(worker);
    const terminate = worker.terminate.bind(worker);
    worker.postMessage = (...values) => {
      if (!state.hold || (state.passParse && /parse_worker/.test(String(args[0])))) return post(...values);
      state.workers.push(worker);
    };
    worker.terminate = () => { state.workers = state.workers.filter(item => item !== worker); terminate(); };
    return worker;
  } });
  const frame = window.requestAnimationFrame.bind(window);
  const cancel = window.cancelAnimationFrame.bind(window);
  let token = 0;
  window.requestAnimationFrame = callback => {
    if (callback.name === "renderBatch") {
      if (state.fail) {
        state.fail = false;
        throw new Error("Injected detached SVG failure", { cause: new Error("Frame unavailable") });
      }
      if (state.hold) {
        state.frames.set(--token, callback);
        return token;
      }
    }
    return frame(callback);
  };
  window.cancelAnimationFrame = id => { if (!state.frames.delete(id)) cancel(id); };
}

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1840, height: 980 }, acceptDownloads: true });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(installDelays);
  const locator = selector => page.locator(selector);
  const click = selector => locator(selector).click();
  const pill = locator("#workspaceActivities .workspace-activity-pill:visible");
  const status = locator("#statusBar");
  const mode = locator("#workspaceMode");
  const single = ["schematicMount"], pair = ["leftSchematicMount", "rightSchematicMount"];
  async function waitMode(text) {
    await locator("#workspaceMode:visible, #workspaceModeSummary:visible").filter({ hasText: text }).waitFor();
    await mode.filter({ hasText: text }).waitFor({ state: "attached" });
  }
  async function focus() {
    await locator("#searchInput").fill("top_gate0");
    await click('.search-result[title="top_gate0"] .search-result-main');
    await click("#focusedViewButton");
    await waitMode(/Focused/);
    await locator("#focusedViewButton.is-active").waitFor();
  }
  async function checkRetained(mounts) {
    assert.ok(await page.evaluate(ids => ids.every((id, i) => document.getElementById(id).firstElementChild ===
      window.activityTest.old[i]), mounts), "cancelled operations must retain every mounted drawing");
  }
  async function cancel(label, action, { mounts = single, escape = false, during } = {}) {
    const before = await mode.textContent();
    const selection = await locator("#selectionSummaryButton").textContent();
    const title = await locator("#workspaceTitle").textContent();
    await page.evaluate(ids => {
      window.activityTest.old = ids.map(id => document.getElementById(id).firstElementChild);
      window.activityTest.hold = true;
    }, mounts);
    await action();
    await pill.waitFor();
    // Parsing can finish between two Playwright calls. Compare both views
    // of the same progress update in a single browser task.
    const { caption, summary } = await pill.evaluate(element => ({
      caption: element.querySelector(".activity-caption").textContent,
      summary: element.ownerDocument.getElementById("activityStatus").textContent
    }));
    assert.match(caption, label);
    assert.equal(summary, caption);
    assert.equal(await mode.textContent(), before);
    assert.equal(await locator("#workspaceTitle").textContent(), title);
    await checkRetained(mounts);
    assert.equal(await locator("#selectionSummaryButton").textContent(), selection);
    if (during) await during();
    if (escape) await page.keyboard.press("Escape");
    else await pill.locator("button").click();
    await pill.waitFor({ state: "hidden" });
    await page.waitForFunction(() => !window.activityTest.workers.length && !window.activityTest.frames.size);
    await page.evaluate(() => { window.activityTest.hold = false; });
    await checkRetained(mounts);
    assert.equal(await locator("#selectionSummaryButton").textContent(), selection);
    assert.equal(await mode.textContent(), before);
    assert.equal(await locator("#workspaceTitle").textContent(), title);
    assert.equal(await locator(".is-pending").count(), 0);
    console.log("Cancelled", caption);
  }
  try {
    await page.goto(url);
    await locator("#schematicMount svg").waitFor();
    await locator("#fileInput").setInputFiles({ name: "activity.v", mimeType: "text/plain", buffer: Buffer.from(source) });
    await locator('#schematicMount [data-node-id="cell:top_gate0"]').waitFor({ state: "attached" });
    await status.filter({ hasText: /Ready|Loaded/ }).waitFor();
    await focus();
    const chooseReplacement = () => locator("#fileInput").setInputFiles({
      name: "replacement.v", mimeType: "text/plain", buffer: Buffer.from(makeModule("replacement", 5))
    });
    const goldenDownload = page.waitForEvent("download");
    await locator("#saveGoldenButton").evaluate(button => button.click());
    const goldenPath = await (await goldenDownload).path();
    await cancel(/Opening/, chooseReplacement, { escape: true });
    await page.evaluate(() => { window.activityTest.passParse = true; });
    await cancel(/Opening/, chooseReplacement);
    await cancel(/Opening/, () => locator("#goldenInput").setInputFiles(goldenPath), { escape: true });
    await cancel(/Restoring/, () => click("#moduleBackButton"), { escape: true });
    assert.equal(await locator("#moduleForwardButton").isDisabled(), true);
    const originalSpacing = await locator("#cellSpacingNumberInput").inputValue();
    await cancel(/cell spacing/, async () => {
      await click("#settingsMenu > summary");
      const input = locator("#cellSpacingNumberInput");
      if (!await input.isVisible()) await click("#layoutMenu > summary");
      await input.fill(originalSpacing === "48" ? "52" : "48");
      await input.press("Tab");
    }, { escape: true, during: async () => {
      await page.keyboard.press("Escape");
      await locator("#settingsMenu:not([open])").waitFor();
      assert.equal(await pill.count(), 1, "the menu owns the first Escape");
      for (const id of ["ProcessLog", "Diagnostics"]) {
        const toggle = locator("#toggle" + id + "Button");
        await toggle.click();
        assert.equal(await toggle.getAttribute("aria-expanded"), "true");
        await page.keyboard.press("Escape");
        assert.equal(await toggle.getAttribute("aria-expanded"), "false");
        assert.equal(await toggle.evaluate(el => document.activeElement === el), true);
        assert.equal(await pill.count(), 1, "closing a drawer leaves the pending layout intact");
      }
    } });
    assert.equal(await locator("#cellSpacingNumberInput").inputValue(), originalSpacing);
    await cancel(/Opening peer/, () => click('[data-module-hierarchy-name="peer"]'));
    await cancel(/Switching to Whole/, () => click("#wholeViewButton"), { during: async () => {
      const mount = locator("#schematicMount");
      const before = await mount.locator(".schematic-content").getAttribute("transform");
      const box = await mount.boundingBox();
      await page.mouse.move(box.x + 30, box.y + 120);
      await page.mouse.down();
      await page.mouse.move(box.x + 70, box.y + 130, { steps: 4 });
      await page.mouse.up();
      await page.waitForFunction(value => document.querySelector("#schematicMount .schematic-content").getAttribute("transform") !== value, before);
      const panned = await mount.locator(".schematic-content").getAttribute("transform");
      await page.mouse.wheel(0, -180);
      await page.waitForFunction(value => document.querySelector("#schematicMount .schematic-content").getAttribute("transform") !== value, panned);
    } });
    await cancel(/Opening Compare/, () => click("#compareButton"));
    await click("#compareButton");
    await status.filter({ hasText: "Compare ready" }).waitFor();
    const right = locator("#rightModuleSelect");
    const originalRight = await right.inputValue();
    await cancel(/Opening/, () => locator("#compareRightNetlistInput").setInputFiles({
      name: "extra.v", mimeType: "text/plain", buffer: Buffer.from(makeModule("appended", 5))
    }), { mounts: pair, escape: true });
    assert.equal(await right.inputValue(), originalRight);
    assert.equal(await right.locator('option[value="appended"]').count(), 0);
    await right.selectOption(originalRight === "peer" ? "other" : "peer");
    await cancel(/Opening/, () => locator("#goldenInput").setInputFiles(goldenPath), { mounts: pair });
    await cancel(/Applying Compare/, () => click("#applyCompareButton"), { mounts: pair, escape: true });
    assert.equal(await right.inputValue(), originalRight);
    await focus();
    await cancel(/Switching to Whole/, () => click("#wholeViewButton"), { mounts: pair });
    await click("#compareButton");
    await locator("#compareMount").waitFor({ state: "hidden" });
    await waitMode("Focused");
    await page.evaluate(() => { window.activityTest.fail = true; });
    await click("#wholeViewButton");
    const failure = locator("#processLogList li.level-error").filter({ hasText: "Injected detached SVG failure" });
    await failure.locator("summary").click();
    const details = JSON.parse(await failure.locator("details[open] pre").textContent());
    assert.equal(details.code, "render.mount-failed");
    assert.equal(details.operation, "render.mount");
    assert.equal(details.error.cause.message, "Frame unavailable");
    assert.ok(details.activityId && details.documentId && details.error.stack);
    const downloaded = page.waitForEvent("download");
    await click("#exportProcessLogButton");
    const entries = (await readFile(await (await downloaded).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
    assert.deepEqual(entries.filter(entry => entry.level === "error").map(entry => entry.details), [details]);
    for (const operation of ["history.restore", "layout.spacing", "navigation.module", "view.mode.whole", "compare.enter", "compare.apply"]) {
      assert.ok(entries.some(entry => entry.level === "debug" && entry.details?.code === operation + ".cancelled" &&
        entry.details.activityId && entry.details.recovery === "retained-previous-view"), operation);
    }
    await click("#toggleProcessLogButton");
    await click("#fileMenu > summary");
    await locator("#aigSearchFirstInput").check();
    await locator("#aigFileInput").setInputFiles(fileURLToPath(new URL("../../examples/aig_mapped_names.blif", import.meta.url)));
    await waitMode("Search-first");
    await cancel(/Switching AIG to Whole/, () => click("#wholeViewButton"), { escape: true });
    await click("#wholeViewButton");
    await locator("#schematicMount [data-aig-node]").first().waitFor();
    await waitMode("Whole");
    const style = locator('[data-domain-policy="viewStyle"]');
    await cancel(/Switching AIG to Standard/, () => style.selectOption("standard"));
    assert.equal(await style.inputValue(), "abc");
    assert.ok(await locator("#cancelDomainImportButton").evaluate(button => button.hidden));
    await cancel(/Opening/, chooseReplacement, { escape: true });
    assert.ok(await locator("#domainToolbar").isVisible());
    assert.deepEqual(errors, []);
  } catch (error) {
    console.error({ status: await status.textContent(), mode: await mode.textContent(), errors });
    throw error;
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });
