import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

async function inject(page) {
  await page.route("**/src/ui/aig_panels.js", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("function renderObject(index) {", `$&
      if (globalThis.failObjectRow && index >= 90) {
        globalThis.objectFailures = (globalThis.objectFailures || 0) + 1;
        throw Object.assign(new Error("AIG row unavailable", {
          cause: new Error("Object reader #" + globalThis.objectFailures)
        }), { code: "TEST_AIG_ROW" });
      }`);
    await route.fulfill({ response, body });
  });
}

async function checkFailure({ page }) {
  const inputs = Array.from({ length: 205 }, (_, i) => "pin_" + String(i).padStart(3, "0"));
  const source = `.model test\n.inputs ${inputs.join(" ")}\n.outputs q\n.names pin_000 q\n1 1\n.end`;
  await page.locator("#aigFileInput").setInputFiles({
    name: "test.blif", mimeType: "text/plain", buffer: Buffer.from(source)
  });
  await page.locator('[data-aig-nav-tab="objects"]').click();
  const list = page.locator('[data-aig-list="objects"]');
  const ids = () => list.locator("[data-aig-select]").evaluateAll(nodes => nodes.map(node => node.dataset.aigSelect));
  const jump = list.locator("[data-list-go]");
  const retry = list.getByRole("button", { name: "Retry" });
  for (const duplicate of [true, false]) {
    const before = await ids();
    await page.evaluate(() => { window.failObjectRow = true; });
    await jump.fill("150");
    await jump.press("Enter");
    await retry.waitFor();
    if (duplicate) await retry.click();
    assert.deepEqual(await ids(), before, "failed frame retains the last valid rows");
    await page.evaluate(() => { window.failObjectRow = false; });
    await retry.click();
    await retry.waitFor({ state: "hidden" });
    await jump.fill("1");
    await jump.press("Enter");
    await list.locator('[title="000"]').waitFor();
  }
  assert.equal(await page.evaluate(() => window.objectFailures), 3);
  const code = "aig.panel.list.failed";
  const { visible, entries } = await readFailureLog(page, "warning", code, 2);
  for (const details of visible) {
    assert.equal(details.code, code);
    assert.equal(details.operation, "aig.panel.list");
    assert.equal(details.list, "objects");
    assert.equal(details.group, "navigator");
    assert.ok(details.documentId && details.documentRevision != null && details.sessionId);
    assert.equal(details.error.code, "TEST_AIG_ROW");
    assert.equal(details.error.message, "AIG row unavailable");
    assert.match(details.error.stack, /renderObject/);
    assert.ok(details.start <= 149 && details.end > 149);
    assert.deepEqual(entries.find(row => row.details?.error?.cause?.message === details.error.cause.message)?.details, details);
  }
  assert.deepEqual(visible.map(item => item.error.cause.message).sort(), ["Object reader #1", "Object reader #3"]);
}

async function injectAnalysis(page) {
  await page.route("**/src/ui/aig_structure_panels.js", async route => {
    const response = await route.fetch();
    const original = await response.text();
    const target = /function resultRow\([^)]*\)\s*\{/;
    assert.match(original, target, "The analysis failure probe must target the mounted row reader");
    const body = original.replace(target, `$&
      if (globalThis.failAnalysis) throw new Error("AIG result unavailable", { cause: new Error("Result reader") });`);
    await route.fulfill({ response, body });
  });
}

async function checkAnalysis({ page }) {
  const buffer = await readFile(new URL("../fixtures/aig/structure_analysis.blif", import.meta.url));
  await page.evaluate(() => { window.failAnalysis = true; });
  await page.locator("#aigFileInput").setInputFiles({ name: "test.blif", mimeType: "text/plain", buffer });
  await page.locator('[data-aig-nav-tab="analysis"]').click();
  const list = page.locator('[data-aig-list="analysis-reconvergence"]');
  const retry = list.getByRole("button", { name: "Retry" });
  await retry.click();
  await page.evaluate(() => { window.failAnalysis = false; });
  await retry.click();
  await list.locator("[data-aig-analysis-select]").first().waitFor();
  assert.equal(await page.locator("[data-aig-analysis-status]").getAttribute("data-aig-analysis-status"), "complete");
  const code = "aig.analysis.list.failed";
  const { visible: [details], entries } = await readFailureLog(page, "warning", code, 1);
  assert.equal(details.operation, "aig.analysis.list");
  assert.equal(details.list, "analysis-reconvergence");
  assert.equal(details.group, "analysis-results");
  assert.ok(details.sessionId && details.documentId && details.viewScopeId);
  assert.equal(details.error.cause.message, "Result reader");
  assert.match(details.error.stack, /resultRow/);
  assert.deepEqual(entries.filter(row => row.details?.code === code).map(row => row.details), [details]);
}

const viewport = { width: 1600, height: 900 };
await runInspectorCases({ setup: inject, run: checkFailure, viewport }, { setup: injectAnalysis, run: checkAnalysis, viewport });
console.log("AIG list recovery, scope, deduplication and JSONL export passed");
