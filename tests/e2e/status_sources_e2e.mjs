import assert from "node:assert/strict";
import { importDesign, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

const widths = [760, 800, 1024, 1366, 1600];
const name = "candidate_" + "long_hierarchy_source_".repeat(10) + "<i>&123.v";
const design = cell => `module top(input a, output y); BUF ${cell}(.A(a), .Y(y)); endmodule`;

async function checkCopy(page, field, expected) {
  assert.equal(await field.inputValue(), expected);
  assert.ok(await field.evaluate(el => el.readOnly && document.activeElement === el));
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Control+c");
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), expected);
}

async function checkSource(page, field, expected) {
  await page.keyboard.press("Tab");
  assert.ok(await field.evaluate(el => el.scrollHeight - el.scrollTop <= el.clientHeight + 1),
    "The filename and disambiguating suffix should be in view");
  await checkCopy(page, field, expected);
}

async function checkStatus(page, sources) {
  const dialog = page.locator("#statusSourcesDialog");
  const trigger = page.locator("#statusSourcesButton");
  for (const width of widths) {
    await page.setViewportSize({ width, height: width <= 1024 ? 600 : 900 });
    const status = await page.locator("#statusBar").textContent();
    const controls = ["statusSourcesButton", "fitButton", ...(sources.length === 2
      ? ["applyCompareButton", "leftSchematicMount", "rightSchematicMount"] : ["schematicMount"])];
    for (const id of controls) {
      const box = await page.locator("#" + id).boundingBox();
      assert.ok(box && box.width > 0 && box.height > 0 && box.x >= 0 && box.x + box.width <= width + 1,
        `${id} is clipped at ${width}px: ${JSON.stringify(box)}`);
    }
    await page.locator("#toggleDiagnosticsButton").focus();
    await page.keyboard.press("Shift+Tab");
    assert.ok(await trigger.evaluate(el => document.activeElement === el));
    await page.keyboard.press("Enter");
    await dialog.waitFor();
    await checkCopy(page, page.locator("#statusResultText"), status);
    await checkSource(page, page.locator("#statusSourceText"), sources[0]);
    const second = page.locator("#statusSourceBText");
    assert.equal(await second.isVisible(), sources.length === 2);
    if (sources.length === 2) {
      await checkSource(page, second, sources[1]);
    }
    assert.equal(await dialog.locator("i").count(), 0);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.ok(await trigger.evaluate(el => document.activeElement === el));
  }
}

await runInspectorCases({ viewport: { width: 800, height: 600 }, async run({ page }) {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await importDesign(page, name, design("first"));
  const status = page.locator("#statusBar");
  await status.filter({ hasText: "Loaded " + name }).waitFor();
  assert.ok(await status.evaluate(el => el.scrollWidth > el.clientWidth));
  assert.ok(await page.locator("#statusSourcesButton").isVisible(), "Cannot inspect the clipped result and hidden source");
  await checkStatus(page, [name]);

  await page.locator("#addDesignInput").setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(design("second")) });
  await status.filter({ hasText: " (2)" }).waitFor();
  await page.locator("#compareButton").click();
  await page.locator("#rightSchematicMount svg").waitFor();
  await status.filter({ hasText: "Compare ready" }).waitFor();
  const left = page.locator("#leftModuleSelect"), right = page.locator("#rightModuleSelect");
  const sources = [await left.inputValue(), await right.inputValue()].map(key => key.slice("top [".length, -1));
  assert.deepEqual([...sources].sort(), [name, name + " (2)"]);
  // A pending menu choice must never be reported as the applied canvas source.
  await left.selectOption(await right.inputValue());
  await page.locator("#compareDraftStatus").filter({ hasText: "Not applied" }).waitFor();
  await checkStatus(page, sources);

  const before = await status.textContent();
  await page.locator("#statusSourcesDialog").evaluate(dialog => {
    dialog.showModal = () => { throw new Error("dialog unavailable"); };
  });
  await page.locator("#statusSourcesButton").click();
  assert.equal(await status.textContent(), before);
  const { visible: [details], entries } = await readFailureLog(page, "warning", "workbench.status-unavailable", 1);
  assert.equal(details.operation, "workbench.status");
  assert.equal(details.view, "compare");
  assert.ok(details.documentId && details.documentRevision);
  assert.match(details.error.stack, /dialog unavailable/);
  assert.deepEqual(entries.filter(entry => entry.details?.code === details.code).map(entry => entry.details), [details]);
} });
console.log("Verified complete status and applied source copies at 760–1600px, Escape, draft isolation, Log and JSONL");
