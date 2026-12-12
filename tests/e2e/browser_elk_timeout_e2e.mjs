import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runBrowserTest, withBrowserTestTimeout } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));

async function createProbe(browser, url, body) {
  const page = await browser.newPage(), nativeErrors = [];
  let release, requests = 0;
  const gate = new Promise(resolve => { release = resolve; });
  page.on("pageerror", error => nativeErrors.push({ name: error.name, message: error.message }));
  await page.route("**/elk-timeout-probe.html", route => route.fulfill({
    contentType: "text/html", body: "<!doctype html><title>ELK timeout ownership</title>"
  }));
  await page.route("**/elk.bundled.js", async route => {
    requests++;
    await gate;
    await route.fulfill({ contentType: "text/javascript", body });
  });
  await page.goto(new URL("/elk-timeout-probe.html", url).href);
  await page.evaluate(async () => {
    const { createBrowserElkFactory } = await import("/src/platform/elk_runtime.js");
    const { installRuntimeErrorHandlers } = await import("/src/ui/runtime_error_controller.js");
    const { hasFailureLocationOwner } = await import("/src/foundation/failure_ownership.js");
    const probe = window.__elkTimeoutProbe = { events: [], observed: [] };
    window.addEventListener("error", event => probe.events.push({
      name: event.error?.name, message: event.message,
      currentIsOld: document.currentScript === probe.firstScript,
      oldRemoved: probe.firstScript.isConnected === false
    }), true);
    installRuntimeErrorHandlers({ target: window, report: (message, details) =>
      probe.observed.push({ message, eventType: details.eventType, errorName: details.error?.name }) });
    // Exercise the no-Worker compatibility path and its late script ownership.
    const Worker = window.Worker;
    window.Worker = undefined;
    try { probe.factory = createBrowserElkFactory(window, { timeoutMs: 150 }); }
    finally { window.Worker = Worker; }
    probe.settle = promise => promise.then(() => ({ ok: true }), error => ({ code: error.code }));
    probe.first = probe.settle(probe.factory());
    probe.firstScript = document.querySelector('script[src*="elk.bundled.js"]');
    probe.hasUrlClaim = () => hasFailureLocationOwner(window, probe.firstScript.src);
  });
  return { page, nativeErrors, release, requests: () => requests };
}

const report = await runBrowserTest(({ browser, url }) => withBrowserTestTimeout(async () => {
  const results = [];
  for (const mode of ["execution", "syntax"]) {
    const probe = await createProbe(browser, url, mode === "execution"
      ? 'throw new Error("late timed-out ELK execution");'
      : 'function invalidTimedOutElk( {');
    const { page, nativeErrors } = probe;
    try {
      assert.deepEqual(await page.evaluate(() => window.__elkTimeoutProbe.first), { code: "ELK_RUNTIME_LOAD_TIMEOUT" });
      assert.equal(await page.evaluate(() => window.__elkTimeoutProbe.hasUrlClaim()), false);
      probe.release();
      await page.waitForFunction(() => window.__elkTimeoutProbe.events.length === 1);
      const late = await page.evaluate(() => ({ events: window.__elkTimeoutProbe.events,
        observed: window.__elkTimeoutProbe.observed, claimed: window.__elkTimeoutProbe.hasUrlClaim() }));
      assert.deepEqual(late.observed, [], "a detached timed-out script cannot contaminate the active operation log");
      assert.equal(late.claimed, false, "late suppression must not retain a URL blacklist");
      assert.equal(late.events[0].currentIsOld, true);
      assert.equal(late.events[0].oldRemoved, true);
      assert.equal(nativeErrors.length, 1, "native browser exception reporting is preserved");
      assert.equal(nativeErrors[0].name, mode === "execution" ? "Error" : "SyntaxError");
      await page.evaluate(() => setTimeout(() => { throw new Error("unrelated error remains visible"); }, 0));
      await page.waitForFunction(() => window.__elkTimeoutProbe.observed.length === 1);
      const unrelated = await page.evaluate(() => window.__elkTimeoutProbe.observed);
      assert.match(unrelated[0].message, /unrelated error remains visible/);
      assert.equal(nativeErrors.length, 2);
      results.push({ case: `timeout-late-${mode}`, nativeErrors: nativeErrors.length, unrelatedErrorsObserved: unrelated.length });
    } finally { await page.close(); }
  }

  const probe = await createProbe(browser, url,
    'if (document.currentScript === window.__elkTimeoutProbe.firstScript) throw new Error("old timed-out ELK failure"); else window.ELK = class Elk {};');
  try {
    const { page, nativeErrors } = probe;
    assert.deepEqual(await page.evaluate(() => window.__elkTimeoutProbe.first), { code: "ELK_RUNTIME_LOAD_TIMEOUT" });
    await page.evaluate(() => {
      const probe = window.__elkTimeoutProbe;
      probe.second = probe.settle(probe.factory());
      probe.secondScript = document.querySelector('script[src*="elk.bundled.js"]');
    });
    assert.equal(await page.evaluate(() => window.__elkTimeoutProbe.secondScript !== window.__elkTimeoutProbe.firstScript), true);
    // Chromium can coalesce both script elements into one in-flight request.
    // Waiting for a second HTTP request would deadlock this exact regression.
    probe.release();
    assert.deepEqual(await page.evaluate(() => window.__elkTimeoutProbe.second), { ok: true },
      "the old script's exception must not reject the new script's valid constructor");
    const result = await page.evaluate(() => ({ events: window.__elkTimeoutProbe.events,
      observed: window.__elkTimeoutProbe.observed, claimed: window.__elkTimeoutProbe.hasUrlClaim() }));
    assert.deepEqual(result.observed, []);
    assert.equal(result.claimed, false);
    assert.equal(result.events.length, 1);
    assert.equal(result.events[0].currentIsOld, true);
    assert.deepEqual(nativeErrors, [{ name: "Error", message: "old timed-out ELK failure" }]);
    assert.ok(probe.requests() >= 1 && probe.requests() <= 2);
    results.push({ case: "timeout-retry-overlap", requests: probe.requests(), retrySucceeded: true, nativeErrors: nativeErrors.length });
  } finally { await probe.page.close(); }
  return results;
}, 15000, "ELK timeout ownership scenarios"), { root, chromium, executablePath: process.env.NGB_CHROME });

console.log(JSON.stringify({ workflow: "elk-timeout-late-errors-and-overlapping-retry", results: report }));
