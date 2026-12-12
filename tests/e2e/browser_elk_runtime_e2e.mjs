import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest, withBrowserTestTimeout } from "./browser_test_session.mjs";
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
  async function open({ timeoutMs } = {}) {
    const page = await browser.newPage(), requests = [], errors = [];
    page.setDefaultTimeout(12000);
    page.context().on("request", request => { if (request.url().includes("elk.bundled.js")) requests.push(request.url()); });
    if (timeoutMs) await page.context().route("**/src/platform/elk_runtime.js", async route => {
      const response = await route.fetch();
      const script = await response.text();
      assert.match(script, /ELK_RUNTIME_LOAD_TIMEOUT_MS = 30000/);
      await route.fulfill({ response, body: script.replace("ELK_RUNTIME_LOAD_TIMEOUT_MS = 30000",
        "ELK_RUNTIME_LOAD_TIMEOUT_MS = " + timeoutMs) });
    });
    await page.addInitScript(() => {
      window.elkProbe = { attempts: [], terminated: 0 };
      const send = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function(payload, ...rest) {
        const request = payload?.request;
        if (request?.kind !== "workspace") return send.call(this, payload, ...rest);
        if (window.elkProbe.failAnchor && request.provider === "native-layered") {
          window.elkProbe.attempts.push(request.provider);
          throw Object.assign(new Error("Injected AL worker transport failure", {
            cause: new Error("Original AL transport cause")
          }), { code: "TEST_AL_TRANSPORT" });
        }
        send.call(this, payload, ...rest);
        window.elkProbe.attempts.push(request.provider);
        if (request.provider === "elk-layered") {
          const terminate = Worker.prototype.terminate.bind(this);
          this.terminate = () => { window.elkProbe.terminated++; terminate(); };
        }
      };
    });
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
    await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Compare ready"));
    await page.locator("#leftModuleSelect").selectOption("left_top");
    await page.locator("#rightModuleSelect").selectOption("right_top");
    await click(page, "#applyCompareButton");
    await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Compare ready"));
  }
  const ready = page => page.waitForFunction(() =>
    /^(Ready|Compare ready) \(ELK/.test(document.querySelector("#statusBar").textContent));
  async function openLog(page) {
    if (await page.locator("#settingsMenu").evaluate(element => element.open)) {
      await page.locator("#settingsMenu > summary").click();
    }
    if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") {
      await page.locator("#toggleProcessLogButton").click();
    }
  }
  async function exportedEntries(page) {
    await openLog(page);
    const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#exportProcessLogButton").click()]);
    const jsonl = await readFile(await download.path(), "utf8");
    return jsonl.trim().split("\n").map(JSON.parse);
  }
  const exportedErrors = async page => (await exportedEntries(page)).filter(entry => entry.level === "error");
  const resetProbe = (page, failAnchor = false) => page.evaluate(failAnchor => {
    window.elkProbe.attempts = [];
    window.elkProbe.failAnchor = failAnchor;
    window.elkProbe.mounted = ["schematicMount", "leftSchematicMount", "rightSchematicMount"]
      .map(id => document.getElementById(id).firstElementChild);
  }, failAnchor);
  const retained = page => page.evaluate(() => ["schematicMount", "leftSchematicMount", "rightSchematicMount"]
    .every((id, i) => window.elkProbe.mounted[i] === document.getElementById(id).firstElementChild));
  async function assertAttempts(page, comparison, fallback = false) {
    const attempts = await page.evaluate(() => window.elkProbe.attempts);
    const lanes = comparison ? 2 : 1;
    assert.deepEqual(attempts, [...(fallback ? Array(lanes).fill("native-layered") : []),
      ...Array(lanes).fill("elk-layered")]);
    assert.equal(await page.evaluate(() => typeof window.ELK), "undefined");
  }

  for (const comparison of [false, true]) {
    const f = await open();
    if (comparison) await compare(f.page);
    await resetProbe(f.page);
    await setProvider(f.page, "elk-layered");
    await ready(f.page);
    assert.equal(await f.page.locator("#layoutProviderSelect").inputValue(), "elk-layered");
    await assertAttempts(f.page, comparison);
    assert.ok(f.requests.length >= 1 && f.requests.length <= (comparison ? 2 : 1));
    assert.deepEqual(f.errors, []);
    results.push({ case: comparison ? "compare-success" : "single-success", requests: f.requests.length,
      status: await f.page.locator("#statusBar").innerText() });
    await f.page.close();
  }

  for (const terminalElkFailure of [false, true]) for (const comparison of [false, true]) {
    const f = await open();
    if (comparison) await compare(f.page);
    await resetProbe(f.page, true);
    if (terminalElkFailure) await f.page.context().route("**/elk.bundled.js", route => route.abort("failed"));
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
    await openLog(f.page);
    const row = f.page.locator("#processLogList li").filter({ hasText: "Injected AL worker transport failure" }).first();
    const failure = await row.locator("summary").evaluate(summary => {
      const details = summary.parentElement;
      if (!details.open) summary.click();
      if (!details.open) throw new Error("Process Log details did not open");
      return JSON.parse(details.querySelector("pre").textContent);
    });
    const entries = await exportedEntries(f.page);
    const errors = entries.filter(entry => entry.level === "error");
    assert.equal(failure.operation, "layout.provider");
    assert.equal(failure.code, "layout.provider-failed");
    assert.equal(failure.provider, "native-layered");
    assert.equal(failure.fallbackProvider, "elk-layered");
    assert.equal(failure.error.code, "TEST_AL_TRANSPORT");
    assert.equal(failure.error.cause.message, "Original AL transport cause");
    assert.equal(failure.view, comparison ? "compare" : "single");
    assert.ok(Number.isInteger(failure.requestId));
    await assertAttempts(f.page, comparison, true);
    assert.equal(await f.page.locator("#layoutProviderSelect").inputValue(), terminalElkFailure ? "native-layered" : "elk-layered");
    assert.equal(errors.length, terminalElkFailure ? 1 : 0);
    assert.equal(failure.outcome, "fallback");
    assert.deepEqual(entries.filter(entry => entry.level === "warning" && entry.details?.code === "layout.provider-failed")
      .map(entry => entry.details), [failure], "the owning AL warning survives JSONL unchanged");
    if (terminalElkFailure) {
      assert.ok(await retained(f.page));
      assert.equal(errors[0].details.provider, "elk-layered");
      assert.equal(errors[0].details.fallbackProvider, null);
      assert.equal(errors[0].details.outcome, "failed");
      assert.equal(errors[0].details.error.code, "ELK_RUNTIME_LOAD_FAILED");
    }
    assert.deepEqual(f.errors, []);
    results.push({ case: (comparison ? "compare-" : "single-") + (terminalElkFailure ? "al-and-elk-failed" : "al-fallback-elk-success"),
      alAttempts: comparison ? 2 : 1, requests: f.requests.length,
      owningErrors: errors.length, jsonl: "matched" });
    await f.page.close();
  }

  for (const failureKind of ["network", "execution", "syntax"]) for (const comparison of [false, true]) {
    const f = await open();
    if (comparison) await compare(f.page);
    await resetProbe(f.page);
    await f.page.context().route("**/elk.bundled.js", route => failureKind === "network" ? route.abort("failed") : route.fulfill({
      contentType: "text/javascript", body: failureKind === "execution"
        ? 'throw new Error("injected ELK evaluation failure", {cause: new Error("original script cause")});'
        : 'function invalid( {'
    }));
    await setProvider(f.page, "elk-layered");
    const row = f.page.locator("#processLogList li").filter({
      hasText: /Could not (load|execute) the offline ELK runtime|Vendored ELK did not expose its constructor/
    }).first();
    const failure = await row.locator("summary").evaluate(summary => {
      if (!summary.parentElement.open) summary.click();
      return JSON.parse(summary.parentElement.querySelector("pre").textContent);
    });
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
    assert.equal(await f.page.locator("#layoutProviderSelect").inputValue(), "native-layered");
    assert.ok(await retained(f.page));
    await assertAttempts(f.page, comparison);
    assert.deepEqual(errors.map(entry => entry.details), [failure], "one owning error must survive JSONL unchanged");
    assert.deepEqual(f.errors, [], "worker exceptions belong to the owning operation");
    if (failureKind !== "network") {
      assert.equal(failure.error.cause.name, failureKind === "execution" ? "Error" : "SyntaxError");
      assert.match(failure.error.cause.stack, failureKind === "execution" ? /elk\.bundled\.js/ : /^SyntaxError:/);
      if (failureKind === "execution") assert.ok(failure.error.diagnostic.line > 0);
      if (failureKind === "execution") assert.equal(failure.error.cause.cause.message, "original script cause");
    }
    results.push({ case: (comparison ? "compare-" : "single-") + failureKind, requests: f.requests.length,
      errorCode: failure.error.code, assetPath: failure.error.diagnostic.assetPath, jsonl: "matched" });
    await f.page.close();
  }

  for (const cancelledFailure of ["network", "execution"]) {
    const f = await open();
    await resetProbe(f.page);
    let release, seen, block = true;
    const caught = new Promise(resolve => { seen = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    await f.page.context().route("**/elk.bundled.js", async route => {
      if (!block) { await route.continue(); return; }
      seen(); await gate;
      if (cancelledFailure === "network") await route.abort("failed");
      else await route.fulfill({contentType:"text/javascript", body:'throw new Error("cancelled ELK evaluation failure");'});
    });
    await setProvider(f.page, "elk-layered");
    await f.page.locator("#workspaceActivities .workspace-activity-pill:visible")
      .filter({ hasText: /Loading ELK/ }).waitFor();
    await withBrowserTestTimeout(caught, 12000, "ELK request before cancellation");
    if (await f.page.locator("#settingsMenu").evaluate(element => element.open)) {
      await f.page.locator("#settingsMenu > summary").click();
    }
    if (cancelledFailure === "network") await f.page.keyboard.press("Escape");
    else await f.page.locator("#workspaceActivities .workspace-activity-pill:visible button").click();
    await f.page.waitForFunction(() => window.elkProbe.terminated === 1 &&
      document.querySelector("#layoutProviderSelect").value === "native-layered");
    assert.ok(await retained(f.page));
    release();
    await assertAttempts(f.page, false);
    assert.doesNotMatch(await f.page.locator("#processLogList").innerText(), /Could not load the offline ELK runtime/);
    assert.deepEqual(await exportedErrors(f.page), [], "cancelled managed resource errors must not reach the global fallback log");
    assert.equal(await f.page.locator("#layoutProviderSelect").inputValue(), "native-layered");
    block = false;
    await setProvider(f.page, "elk-layered");
    await ready(f.page);
    assert.equal(await f.page.locator("#layoutProviderSelect").inputValue(), "elk-layered");
    assert.equal(f.requests.length, 2, "a failed cancelled load must allow an explicit retry");
    assert.deepEqual(f.errors, []);
    results.push({ case: "cancel-and-retry-" + cancelledFailure, requests: f.requests.length, staleFailureLogged: false });
    await f.page.close();
  }
  for (const lateFailure of ["execution", "syntax"]) {
    const f = await open({ timeoutMs: 1000 });
    await resetProbe(f.page);
    let releaseOld, releaseRetry, firstSeen, retrySeen, count = 0;
    const oldGate = new Promise(resolve => { releaseOld = resolve; });
    const retryGate = new Promise(resolve => { releaseRetry = resolve; });
    const firstRequest = new Promise(resolve => { firstSeen = resolve; });
    const retryRequest = new Promise(resolve => { retrySeen = resolve; });
    await f.page.context().route("**/elk.bundled.js", async route => {
      if (++count === 1) {
        firstSeen(); await oldGate;
        await route.fulfill({contentType:"text/javascript", body:lateFailure === "execution"
          ? 'throw new Error("timed-out ELK execution");' : 'function invalid( {'});
      } else { retrySeen(); await retryGate; await route.continue(); }
    });
    await setProvider(f.page, "elk-layered");
    await f.page.locator("#processLogList li").filter({hasText:"Offline ELK runtime loading timed out"})
      .locator("summary").evaluate(summary => { if (!summary.parentElement.open) summary.click(); });
    await withBrowserTestTimeout(firstRequest, 12000, "ELK request before timeout");
    await f.page.waitForFunction(() => document.querySelector("#statusBar").textContent.startsWith("Layout failed:"));
    const original = await exportedErrors(f.page);
    assert.equal(original.length, 1);
    assert.equal(original[0].details.error.code, "ELK_RUNTIME_LOAD_TIMEOUT");
    assert.ok(await retained(f.page));
    releaseOld();
    assert.deepEqual(await exportedErrors(f.page), original, "late exceptions add no current-view error");
    await setProvider(f.page, "elk-layered");
    await withBrowserTestTimeout(retryRequest, 12000, "ELK retry after timeout");
    releaseRetry(); await ready(f.page);
    assert.equal(await f.page.locator("#layoutProviderSelect").inputValue(), "elk-layered");
    assert.deepEqual(await exportedErrors(f.page), original, "late exceptions add no current-view error");
    assert.deepEqual(f.errors, [], "a terminated Worker cannot report against the active page");
    results.push({case:"timeout-late-" + lateFailure, requests:count, retry:"succeeded", staleFailureLogged:false});
    await f.page.close();
  }
  return results;
}, { root, chromium, executablePath: process.env.NGB_CHROME });
console.log(JSON.stringify({ workflow: "lazy-elk-single-compare-cancel-retry-failure-log-jsonl", results: report }));
