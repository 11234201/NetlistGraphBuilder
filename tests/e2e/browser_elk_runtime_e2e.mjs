import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";
const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const fixture = await readFile(new URL("../fixtures/mapped/sop/sop_001_mapped.v", import.meta.url), "utf8");
const source = fixture.replace(/module tc\(/, "module left_top(") + "\n" + fixture.replace(/module tc\(/, "module right_top(");

const report = await runBrowserTest(async ({ browser, url }) => {
  const results = [];
  async function click(page, selector) {
    const target = page.locator(selector);
    for (const menu of await target.locator("xpath=ancestor::details").all()) {
      if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
    }
    await target.click();
  }
  async function open() {
    const page = await browser.newPage(), requests = [], errors = [];
    page.on("request", request => { if (request.url().includes("elk.bundled.js")) requests.push(request.url()); });
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(url);
    await page.locator("#schematicMount svg").waitFor();
    assert.equal(requests.length, 0, "Anchor cold startup must not request ELK");
    await page.locator("#fileInput").setInputFiles({ name: "elk_runtime.v", mimeType: "text/plain", buffer: Buffer.from(source) });
    await page.locator('#schematicMount [data-node-id="cell:_06_"]').waitFor();
    await page.waitForFunction(() => !document.querySelector("#exportSvgButton").disabled);
    assert.equal(requests.length, 0, "Anchor import must not request ELK");
    return { page, requests, errors };
  }
  async function setProvider(page, id) {
    const target = page.locator("#layoutProviderSelect");
    for (const menu of await target.locator("xpath=ancestor::details").all()) {
      if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
    }
    await target.selectOption(id);
  }
  async function compare(page) {
    await click(page, "#compareButton");
    await page.locator("#leftModuleSelect").selectOption("left_top");
    await page.locator("#rightModuleSelect").selectOption("right_top");
    await click(page, "#applyCompareButton");
    await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Compare ready"));
  }
  const ready = (page, comparison = false) => page.waitForFunction(comparison => comparison
    ? document.querySelector("#statusBar").textContent.includes("Compare ready")
    : document.querySelector("#statusBar").textContent.startsWith("Ready ("), comparison);
  async function exportedErrors(page) {
    if (await page.locator("#settingsMenu").evaluate(element => element.open)) {
      await page.locator("#settingsMenu > summary").click();
    }
    if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") {
      await page.locator("#toggleProcessLogButton").click();
    }
    const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#exportProcessLogButton").click()]);
    const jsonl = await readFile(await download.path(), "utf8");
    return jsonl.trim().split("\n").map(JSON.parse).filter(entry => entry.level === "error");
  }

  for (const comparison of [false, true]) {
    const f = await open();
    if (comparison) await compare(f.page);
    await setProvider(f.page, "elk-layered");
    await f.page.waitForFunction(() => typeof window.ELK === "function");
    await ready(f.page, comparison);
    assert.equal(await f.page.locator("#layoutProviderSelect").inputValue(), "elk-layered");
    assert.equal(f.requests.length, 1, "Compare must share a single script download");
    assert.deepEqual(f.errors, []);
    results.push({ case: comparison ? "compare-success" : "single-success", requests: f.requests.length,
      status: await f.page.locator("#statusBar").innerText() });
    await f.page.close();
  }

  for (const terminalElkFailure of [false, true]) for (const comparison of [false, true]) {
    const f = await open();
    if (comparison) await compare(f.page);
    await f.page.evaluate(() => {
      const OriginalWorker = window.Worker;
      window.__ngbAlWorkerAttempts = 0;
      window.Worker = new Proxy(OriginalWorker, {
        construct(target, args) {
          if (String(args[0]).includes("native_layout_worker.js")) {
            window.__ngbAlWorkerAttempts++;
            throw Object.assign(new Error("Injected AL worker startup failure", {
              cause: new Error("Original AL transport cause")
            }), { code: "TEST_AL_TRANSPORT" });
          }
          return Reflect.construct(target, args);
        }
      });
    });
    if (terminalElkFailure) await f.page.route("**/elk.bundled.js", route => route.abort("failed"));
    const spacingInput = f.page.locator("#cellSpacingNumberInput");
    for (const menu of await spacingInput.locator("xpath=ancestor::details").all()) {
      if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
    }
    await spacingInput.fill("36");
    await spacingInput.press("Tab");
    if (terminalElkFailure) {
      await f.page.waitForFunction(() => document.querySelector("#statusBar").textContent.startsWith("Layout failed:"));
    } else await f.page.waitForFunction(() => document.querySelector("#layoutProviderSelect").value === "elk-layered" &&
      /^(Ready|Compare ready) \(ELK/.test(document.querySelector("#statusBar").textContent));
    const row = f.page.locator("#processLogList li").filter({ hasText: "Injected AL worker startup failure" }).first();
    const failure = await row.locator("summary").evaluate(summary => {
      const details = summary.parentElement;
      if (!details.open) summary.click();
      if (!details.open) throw new Error("Process Log details did not open");
      return JSON.parse(details.querySelector("pre").textContent);
    });
    const errors = await exportedErrors(f.page);
    assert.equal(failure.operation, "layout.provider");
    assert.equal(failure.code, "layout.provider-failed");
    assert.equal(failure.provider, "native-layered");
    assert.equal(failure.fallbackProvider, "elk-layered");
    assert.equal(failure.error.code, "TEST_AL_TRANSPORT");
    assert.equal(failure.error.cause.message, "Original AL transport cause");
    assert.equal(failure.view, comparison ? "compare" : "single");
    assert.ok(Number.isInteger(failure.requestId));
    assert.equal(await f.page.evaluate(() => window.__ngbAlWorkerAttempts), comparison ? 2 : 1,
      "each initial Compare side can own one AL worker; fallback must not start AL again");
    assert.equal(f.requests.length, 1, "one shared ELK attempt must follow AL failure; compare=" + comparison + ", terminal=" + terminalElkFailure);
    assert.equal(await f.page.locator("#layoutProviderSelect").inputValue(), "elk-layered");
    assert.equal(errors.length, terminalElkFailure ? 2 : 1);
    assert.deepEqual(errors[0].details, failure, "the owning AL error survives JSONL unchanged");
    if (terminalElkFailure) {
      assert.equal(errors[1].details.provider, "elk-layered");
      assert.equal(errors[1].details.fallbackProvider, null);
      assert.equal(errors[1].details.outcome, "failed");
      assert.equal(errors[1].details.error.code, "ELK_RUNTIME_LOAD_FAILED");
    }
    assert.deepEqual(f.errors, []);
    results.push({ case: (comparison ? "compare-" : "single-") + (terminalElkFailure ? "al-and-elk-failed" : "al-fallback-elk-success"),
      alAttempts: await f.page.evaluate(() => window.__ngbAlWorkerAttempts), requests: f.requests.length,
      owningErrors: errors.length, jsonl: "matched" });
    await f.page.close();
  }

  for (const failureKind of ["network", "execution", "syntax"]) for (const comparison of [false, true]) {
    const f = await open();
    if (comparison) await compare(f.page);
    await f.page.route("**/elk.bundled.js", route => failureKind === "network" ? route.abort("failed") : route.fulfill({
      contentType: "text/javascript", body: failureKind === "execution"
        ? 'throw new Error("injected ELK evaluation failure", {cause: new Error("original script cause")});'
        : 'function invalid( {'
    }));
    await setProvider(f.page, "elk-layered");
    const row = f.page.locator("#processLogList li").filter({
      hasText: /Could not (load|execute) the offline ELK runtime|Vendored ELK did not expose its constructor/
    }).first();
    await row.locator("summary").click();
    const failure = JSON.parse(await row.locator("details[open] pre").innerText());
    await f.page.waitForFunction(() => document.querySelector("#statusBar").textContent.startsWith("Layout failed:"));
    const errors = await exportedErrors(f.page);
    assert.equal(errors.length, 1, `${failureKind}: one owning error must be recorded`);
    assert.equal(failure.operation, "layout.provider");
    assert.equal(failure.code, "layout.provider-failed");
    assert.equal(failure.error.code, failureKind === "network" ? "ELK_RUNTIME_LOAD_FAILED" : "ELK_RUNTIME_EXECUTION_FAILED");
    assert.equal(failure.provider, "elk-layered");
    assert.equal(failure.fallbackProvider, null);
    assert.equal(failure.outcome, "failed");
    assert.equal(failure.view, comparison ? "compare" : "single");
    assert.ok(Number.isInteger(failure.requestId));
    assert.match(failure.error.stack, /elk_runtime\.js/);
    assert.equal(failure.error.diagnostic.assetPath, "/vendor/elkjs-0.11.1/lib/elk.bundled.js");
    assert.equal(failure.error.diagnostic.eventType, "error");
    assert.equal(await f.page.locator("#layoutProviderSelect").inputValue(), "elk-layered");
    assert.equal(f.requests.length, 1, "terminal ELK failure must not start another provider attempt");
    assert.deepEqual(errors.map(entry => entry.details), [failure], "one owning error must survive JSONL unchanged");
    if (failureKind === "network") assert.deepEqual(f.errors, []);
    else {
      assert.equal(f.errors.length, 1, "browser native exception reporting remains intact");
      assert.equal(failure.error.cause.name, failureKind === "execution" ? "Error" : "SyntaxError");
      assert.match(failure.error.cause.stack, failureKind === "execution" ? /elk\.bundled\.js/ : /^SyntaxError:/);
      assert.ok(failure.error.diagnostic.line > 0);
      if (failureKind === "execution") assert.equal(failure.error.cause.cause.message, "original script cause");
    }
    results.push({ case: (comparison ? "compare-" : "single-") + failureKind, requests: f.requests.length,
      errorCode: failure.error.code, assetPath: failure.error.diagnostic.assetPath, jsonl: "matched" });
    await f.page.close();
  }

  for (const cancelledFailure of ["network", "execution"]) {
    const f = await open();
    let release, seen, block = true;
    const caught = new Promise(resolve => { seen = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    await f.page.route("**/elk.bundled.js", async route => {
      if (!block) { await route.continue(); return; }
      seen(); await gate;
      if (cancelledFailure === "network") await route.abort("failed");
      else await route.fulfill({contentType:"text/javascript", body:'throw new Error("cancelled ELK evaluation failure");'});
    });
    await setProvider(f.page, "elk-layered");
    await caught;
    await setProvider(f.page, "native-layered");
    await ready(f.page);
    release();
    await f.page.waitForFunction(() => !document.querySelector('script[src*="elk.bundled.js"]'));
    assert.doesNotMatch(await f.page.locator("#processLogList").innerText(), /Could not load the offline ELK runtime/);
    assert.deepEqual(await exportedErrors(f.page), [], "cancelled managed resource errors must not reach the global fallback log");
    assert.equal(await f.page.locator("#layoutProviderSelect").inputValue(), "native-layered");
    block = false;
    await setProvider(f.page, "elk-layered");
    await f.page.waitForFunction(() => typeof window.ELK === "function");
    await ready(f.page);
    assert.equal(await f.page.locator("#layoutProviderSelect").inputValue(), "elk-layered");
    assert.equal(f.requests.length, 2, "a failed cancelled load must allow an explicit retry");
    assert.deepEqual(f.errors, cancelledFailure === "network" ? [] : ["cancelled ELK evaluation failure"]);
    results.push({ case: "cancel-and-retry-" + cancelledFailure, requests: f.requests.length, staleFailureLogged: false });
    await f.page.close();
  }
  for (const lateFailure of ["execution", "syntax"]) {
    const f = await open();
    await f.page.evaluate(async () => {
      const {createBrowserElkFactory} = await import("/src/platform/elk_runtime.js");
      const {getLayoutProvider} = await import("/src/layout/layoutProvider.js");
      getLayoutProvider("elk-layered").elkFactory = createBrowserElkFactory(window, {timeoutMs:1000});
    });
    let releaseOld, releaseRetry, firstSeen, retrySeen, count = 0;
    const oldGate = new Promise(resolve => { releaseOld = resolve; });
    const retryGate = new Promise(resolve => { releaseRetry = resolve; });
    const firstRequest = new Promise(resolve => { firstSeen = resolve; });
    const retryRequest = new Promise(resolve => { retrySeen = resolve; });
    await f.page.route("**/elk.bundled.js", async route => {
      if (++count === 1) {
        firstSeen(); await oldGate;
        await route.fulfill({contentType:"text/javascript", body:lateFailure === "execution"
          ? 'throw new Error("timed-out ELK execution");' : 'function invalid( {'});
      } else { retrySeen(); await retryGate; await route.continue(); }
    });
    await setProvider(f.page, "elk-layered");
    await firstRequest;
    await f.page.locator("#processLogList li").filter({hasText:"Offline ELK runtime loading timed out"})
      .locator("summary").click();
    await f.page.waitForFunction(() => document.querySelector("#statusBar").textContent.startsWith("Layout failed:"));
    const original = await exportedErrors(f.page);
    assert.equal(original.length, 1);
    assert.equal(original[0].details.error.code, "ELK_RUNTIME_LOAD_TIMEOUT");
    const lateException = f.page.waitForEvent("pageerror");
    releaseOld(); await lateException;
    assert.deepEqual(await exportedErrors(f.page), original, "late exceptions add no current-view error");
    await setProvider(f.page, "elk-layered");
    await retryRequest;
    releaseRetry(); await ready(f.page);
    assert.equal(await f.page.locator("#layoutProviderSelect").inputValue(), "elk-layered");
    assert.deepEqual(await exportedErrors(f.page), original, "late exceptions add no current-view error");
    assert.equal(f.errors.length, 1, "native browser reporting remains available");
    results.push({case:"timeout-late-" + lateFailure, requests:count, retry:"succeeded", staleFailureLogged:false});
    await f.page.close();
  }
  return results;
}, { root, chromium, executablePath: process.env.NGB_CHROME });
console.log(JSON.stringify({ workflow: "lazy-elk-single-compare-cancel-retry-failure-log-jsonl", results: report }));
