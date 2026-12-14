import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));

export const compactViewport = { width: 1366, height: 768 };

export async function assertPinBits(page, pin, signals) {
  const rows = page.locator("#inspectorPanel [data-object-connections] .pin-signal-table > tbody > tr");
  const details = rows.filter({ has: page.getByText(pin, { exact: true }) }).locator("[data-connection-bit-details]");
  if (!await details.evaluate(element => element.open)) await details.locator("summary").click();
  const mapping = details.locator(".connection-bit-mapping-table");
  await mapping.waitFor();
  const labels = await mapping.locator("code").allTextContents();
  for (const signal of signals) assert.ok(labels.includes(signal), `Missing ${signal} in ${labels}`);
}

export function runInspectorCases(...cases) {
  return runBrowserTest(async ({ browser, url }) => {
    const entry = new URL(url);
    entry.searchParams.set("renderer", "svg");
    const results = [];
    for (const { run, setup, viewport = { width: 1440, height: 900 }, timeout = 12000 } of cases) {
      const page = await browser.newPage({ viewport, acceptDownloads: true });
      page.setDefaultTimeout(timeout);
      const errors = [];
      page.on("pageerror", error => errors.push(error.stack));
      await setup?.(page);
      await page.goto(entry.href);
      assert.deepEqual(errors, [], "The workbench must initialize before importing the design");
      const mount = page.locator("#schematicMount");
      const inspector = page.locator("#selectionDetails");
      await mount.locator("svg").waitFor();
      results.push(await run({ page, mount, inspector, panel: inspector.locator("[data-object-connections]") }));
      assert.deepEqual(errors, []);
      await page.close();
    }
    return results;
  }, { root, chromium, executablePath: process.env.NGB_CHROME || process.env.NGB_BROWSER_PATH });
}

export function macro(total, width = 2) {
  const pins = Array.from({ length: total - 1 }, (_, index) => `.P${index}(a)`).join(",");
  return `module pin${total}(input [${width - 1}:0] a, output y);
    CUSTOM_MACRO one${total}(${pins},.Y(y));
  endmodule`;
}

export function importDesign(page, name, source) {
  return page.locator("#fileInput").setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(source) });
}

export async function changeSetting(control, update) {
  for (const menu of await control.locator("xpath=ancestor::details").all()) {
    if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
  }
  await update();
  const settings = control.page().locator("#settingsMenu");
  if (await settings.evaluate(element => element.open)) await settings.locator(":scope > summary").click();
}

export async function checkConnectionModes(page, bitInput, check) {
  const control = page.locator("#netlistConnectionModeSelect");
  for (const mode of ["bus", "bits"]) {
    if (mode === "bits") await changeSetting(control, async () => {
      await control.selectOption(mode);
      await page.locator(`#schematicMount [data-kind="input"][data-label="${bitInput}"]`).waitFor();
    });
    assert.equal(await control.inputValue(), mode);
    await check(mode);
  }
}

export async function assertSelectedNode(mount, targetId) {
  assert.deepEqual(await mount.locator(".node.is-selected").evaluateAll(nodes =>
    nodes.map(node => node.dataset.nodeId)), [targetId]);
}

export async function readFailureLog(page, level, text, count) {
  if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
  const messages = page.locator(`#processLogList li.level-${level}`).filter({ hasText: text });
  await messages.nth(count - 1).waitFor();
  assert.equal(await messages.count(), count);
  const visible = [];
  for (const message of await messages.all()) {
    await message.locator("summary").click();
    visible.push(JSON.parse(await message.locator("pre").innerText()));
  }
  const download = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const entries = (await readFile(await (await download).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  await page.locator("#closeProcessLogButton").click();
  return { visible, entries };
}
