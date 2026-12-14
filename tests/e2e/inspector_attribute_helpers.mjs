import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));

export function textFile(name, source) {
  return { name, mimeType: "text/plain", buffer: Buffer.from(source) };
}

export function runAttributeTest(run, { timeout = 12000, beforeNavigation } = {}) {
  return runBrowserTest(async ({ browser, url }) => {
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, acceptDownloads: true });
    page.setDefaultTimeout(timeout);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const inspector = page.locator("#selectionDetails");
    const attributes = inspector.locator("[data-object-attributes]");
    const tab = name => inspector.locator(`[data-inspector-tab="${name}"]`).click();

    async function load(name, source) {
      await page.locator("#fileInput").setInputFiles(textFile(name + ".v", source));
      await page.locator("#workspaceTitle").filter({ hasText: name }).waitFor();
      await page.locator("#fitButton").click();
    }

    async function compare() {
      await page.locator("#compareButton").click();
      await page.locator("#statusBar").filter({ hasText: "Compare ready" }).waitFor();
    }

    try {
      await beforeNavigation?.(page);
      const entry = new URL(url);
      entry.searchParams.set("renderer", "svg");
      await page.goto(entry.href);
      await run({ page, inspector, attributes, tab, load, compare, errors });
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  }, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });
}
