import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { mkdir } from "node:fs/promises";
import { runBrowserTest } from "./browser_test_session.mjs";
const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const report = await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage(); const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(url);
  await page.locator("#schematicMount svg").waitFor();
  const settings = page.locator("#settingsMenu");
  const showSettings = async () => { if (!await settings.evaluate((el) => el.open)) await settings.locator(":scope > summary").click(); };
  const menu = page.locator("#libertyMenu");
  const menuSummary = page.locator("#libertyMenuSummary");
  const openLibrary = async () => {
    await showSettings();
    if (!await menu.evaluate((element) => element.open)) await menuSummary.click();
    await page.locator("#libertyPanel").waitFor({ state: "visible" });
  };
  assert.equal(await page.locator(".side-panel #libertyInput").count(), 0);
  assert.equal(await menu.evaluate((element) => element.open), false);
  const canvasBounds = await page.locator("#canvas").boundingBox();
  await showSettings();
  await menuSummary.focus();
  await page.keyboard.press("Enter");
  await page.locator("#libertyPanel").waitFor({ state: "visible" });
  assert.deepEqual(await page.locator("#canvas").boundingBox(), canvasBounds);
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.id === "libertyInput" || document.activeElement.querySelector("#libertyInput") !== null), true);
  await page.keyboard.press("Escape");
  await page.locator("#libertyPanel").waitFor({ state: "hidden" });
  const source = 'module top(input a,b,output z); ODD u(.X(a),.Y(b),.RESULT(z)); endmodule\nmodule alt(input a,b,output z); ODD v(.X(a),.Y(b),.RESULT(z)); endmodule';
  const liberty = 'library(demo){cell(ODD){pin(X){direction:input;}pin(Y){direction:input;}pin(RESULT){direction:output;function:"!(X Y)";}}}';
  const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
  await page.locator("#fileInput").setInputFiles(file("design.v", source));
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Loaded design.v"));
  await openLibrary();
  const chooserPromise = page.waitForEvent("filechooser");
  await page.locator(".liberty-load-button").click();
  await (await chooserPromise).setFiles(file("demo.lib", liberty));
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Loaded Liberty demo.lib"));
  assert.equal(await menu.evaluate((element) => element.open), true);
  // The panel covers the cell at the default viewport. Dismiss it with an outside click.
  await page.locator("#inspectorPanel > .panel-title h2").click();
  await page.locator("#libertyPanel").waitFor({ state: "hidden" });
  assert.equal(await settings.evaluate((element) => element.open), false);
  await page.locator('#schematicMount [data-node-id="cell:u"] .node-shape').first().click();
  const selection = page.locator("#selectionDetails");
  const summary = selection.locator(".inspector-object-summary");
  assert.match(await summary.innerText(), /Inference\s*library/);
  assert.match(await summary.innerText(), /Library\s*demo\s*Library file\s*demo\.lib/);
  await page.locator('[data-inspector-tab="attributes"]').click();
  const attributes = selection.locator("[data-object-attributes]");
  const evidence = attributes.locator("[data-inspector-inference-details]");
  assert.equal(await evidence.evaluate(element => element.open), false);
  assert.match(await attributes.innerText(), /Library logic\s*recognized/);
  assert.doesNotMatch(await attributes.innerText(), /Function RESULT/);
  await evidence.locator("summary").click();
  await evidence.locator("dl").waitFor();
  assert.deepEqual(await evidence.locator("dt:visible").allInnerTexts(), ["Function RESULT"]);
  assert.deepEqual(await evidence.locator("dd:visible").allInnerTexts(), ["!(X Y)"]);
  const fields = await selection.locator("dt:visible").allInnerTexts();
  for (const field of ["Inference", "Library", "Library file", "Library logic", "Function RESULT"]) {
    assert.equal(fields.filter(label => label === field).length, 1, field);
  }
  await openLibrary();
  await page.locator("#libertyInput").setInputFiles(file("broken.lib", "library("));
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("failed"));
  assert.match(await page.locator("#libertySummary").innerText(), /demo.lib/);
  await page.locator("#compareButton").click();
  await page.locator("#leftSchematicMount svg").waitFor();
  await page.locator("#rightSchematicMount svg").waitFor();
  await openLibrary();
  await page.locator("#libertyInput").setInputFiles(file("other.lib", liberty.replace("demo", "other")));
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Loaded Liberty other.lib"));
  await page.locator("#clearLibertyButton").click();
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Liberty unloaded"));
  assert.match(await page.locator("#libertySummary").innerText(), /No library/);
  await page.locator("#compareOptionsMenu > summary").click();
  await page.locator("#exitCompareButton").click();
  await page.locator("#schematicMount svg").waitFor();
  // The complete JSON extends beyond the sniffing prefix and must be applied
  // after the design even though the user dropped it first.
  await page.evaluate(({ source, liberty }) => {
    const transfer = new DataTransfer();
    const timing = JSON.stringify({ metadata: { padding: "x".repeat(70000), note: "netlist-layout-golden" },
      module: "top", points: { "u/RESULT": [0.75, 0.5, -0.25] } });
    transfer.items.add(new File([timing], "drop_timing.json", { type: "application/json" }));
    transfer.items.add(new File([source], "drop.v", { type: "text/plain" }));
    transfer.items.add(new File([liberty], "drop.lib", { type: "text/plain" }));
    window.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
  }, { source, liberty });
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Loaded timing drop_timing.json"));
  await openLibrary();
  assert.match(await page.locator("#libertySummary").innerText(), /drop.lib/);
  await page.keyboard.press("Escape");
  await page.locator('#schematicMount [data-node-id="cell:u"] .node-shape').first().click();
  await page.locator('[data-inspector-tab="timing"]').click();
  assert.match(await page.locator("#selectionDetails").innerText(), /-0\.25/);
  await openLibrary();
  // Exercise the actual Cancel button while a File import is being scanned.
  const buttonCancelMs = await page.evaluate(async () => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["/*", "x".repeat(32 * 1024 * 1024), "*/library(unwanted){}"], "cancel.lib"));
    const input = document.querySelector("#libertyInput");
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    const deadline = performance.now() + 5000;
    while (document.querySelector("#cancelLibertyButton").disabled) {
      if (performance.now() > deadline) throw new Error("Cancel never became available");
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    const started = performance.now();
    document.querySelector("#cancelLibertyButton").click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    return performance.now() - started;
  });
  assert.ok(buttonCancelMs < 500);
  assert.match(await page.locator("#libertySummary").innerText(), /drop.lib/);
  assert.match(await page.locator("#statusBar").innerText(), /cancelled/);
  // Hold the current streaming File read, then unload before its chunk arrives.
  await page.evaluate(() => {
    const originalStream = File.prototype.stream;
    const file = new File(["library(stale){}"], "stale.lib");
    let release, cancelled = false;
    const pending = new Promise((resolve) => { release = resolve; });
    File.prototype.stream = function () {
      if (this.name !== "stale.lib") return originalStream.call(this);
      File.prototype.stream = originalStream;
      window.finishLibertyRead = release;
      return new ReadableStream({
        async pull(controller) {
          const text = await pending;
          if (!cancelled) {
            controller.enqueue(new TextEncoder().encode(text));
            controller.close();
          }
        },
        cancel() { cancelled = true; }
      });
    };
    const transfer = new DataTransfer();
    transfer.items.add(file);
    const input = document.querySelector("#libertyInput");
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await page.waitForFunction(() => typeof window.finishLibertyRead === "function");
  await page.locator("#clearLibertyButton").click();
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Liberty unloaded"));
  await page.evaluate(async () => {
    window.finishLibertyRead("library(stale){}");
    delete window.finishLibertyRead;
    // Let the read's await continuation and cooperative parser checkpoints drain.
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
  assert.match(await page.locator("#libertySummary").innerText(), /No library/);
  assert.match(await page.locator("#statusBar").innerText(), /Liberty unloaded/);
  await page.locator("#libertyInput").setInputFiles(file("fresh.lib", liberty));
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Loaded Liberty fresh.lib"));
  await mkdir(new URL("../../dc_runs/liberty/", import.meta.url), { recursive: true });
  await page.locator(".side-panel").evaluate((panel) => { panel.scrollTop = 0; });
  const viewportChecks = [];
  for (const width of [1440, 1280, 760]) {
    await page.setViewportSize({ width, height: 800 });
    await openLibrary();
    const bounds = await page.locator("#libertyPanel").boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width, `Library panel outside ${width}px viewport`);
    assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 800, "Library panel outside viewport height");
    assert.equal(await page.locator("#clearLibertyButton").isVisible(), true);
    assert.match(await page.locator("#libertySummary").innerText(), /fresh.lib/);
    await page.screenshot({ path: fileURLToPath(new URL(`../../dc_runs/liberty/browser-${width}.png`, import.meta.url)) });
    viewportChecks.push(width);
  }
  await page.locator(".import-menu > summary").click();
  await page.locator("#libertyPanel").waitFor({ state: "hidden" });
  await openLibrary();
  assert.equal(await page.locator(".import-menu").evaluate((element) => element.open), false);
  assert.match(await page.locator("#libertySummary").innerText(), /fresh.lib/);
  await page.keyboard.press("Escape");
  await page.locator("#libertyPanel").waitFor({ state: "hidden" });
  const cancelMs = await page.evaluate(async () => {
    const { createLibertyLibraryService } = await import("/src/domains/netlist/liberty_import.js");
    const { runCooperativeTask } = await import("/src/application/cooperative_task.js");
    const service = createLibertyLibraryService({ execute: runCooperativeTask });
    const text = "/*" + "x".repeat(16 * 1024 * 1024) + "*/library(x){}";
    const started = performance.now();
    const pending = service.importText(text);
    setTimeout(service.cancel, 20);
    try { await pending; throw new Error("Cancellation did not happen"); }
    catch (error) { if (error.name !== "AbortError") throw error; }
    return performance.now() - started;
  });
  assert.ok(cancelMs < 500, `Cancellation took ${cancelMs}ms`);
  assert.deepEqual(errors, []);
  return { workflow: "liberty-toolbar-import-details-failure-compare-unload-drop-timing-json-cancel", viewportChecks, buttonCancelMs, cancelMs, errors };
}, { root, chromium, executablePath: process.env.NGB_CHROME });
console.log(JSON.stringify({ ...report, cleanup: "passed" }));
