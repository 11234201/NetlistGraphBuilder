import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { importDesign, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

const design = `module alpha(input a,output z); BUF left_gate(.A(a),.Y(z)); endmodule
module beta(input b,output y); BUF right_gate(.A(b),.Y(y)); endmodule`;

async function run({ page, mount }) {
  const menu = page.locator("#fileMenu"), guide = page.locator("#compareSvgGuide");
  const svg = menu.locator("#exportSvgButton"), golden = menu.locator("#saveGoldenButton");
  const panel = page.locator("#pathPanel"), dialog = page.locator("#pathReportDialog");
  const left = guide.locator("#openLeftPathForSvg"), right = guide.locator("#openRightPathForSvg");
  const downloads = [];
  page.on("download", download => downloads.push(download.suggestedFilename()));
  async function openMenu(compare) {
    if (!await menu.evaluate(element => element.open)) await menu.locator("summary").click();
    await guide.waitFor({ state: compare ? "visible" : "hidden" });
    assert.equal(await svg.isDisabled(), compare);
    assert.equal(await golden.isDisabled(), compare);
    assert.equal(await svg.textContent(), compare ? "Export SVG (Single only)" : "Export SVG");
  }
  await importDesign(page, "compare.v", design);
  await mount.locator('[data-node-id="cell:left_gate"]').waitFor();
  await openMenu(false);
  await menu.locator("summary").click();
  await page.locator("#compareButton").click();
  await page.locator('#rightSchematicMount [data-node-id="cell:right_gate"]').waitFor();
  await openMenu(true);
  assert.match(await guide.innerText(), /Apply a Show Path query/);
  await right.focus();
  await right.press("Enter");
  await panel.waitFor();
  assert.equal(await page.locator("#pathSide").inputValue(), "right");
  assert.equal(await dialog.isVisible(), false);
  assert.equal(await menu.evaluate(element => element.open), false);
  assert.equal(await page.locator("#pathFind").evaluate(input => input === document.activeElement), true);

  async function applyStart(name, next = "close-report") {
    await page.locator("#pathFind").fill("input:" + name);
    await page.locator('#pathCandidates [data-path-action="starts"]').first().click();
    await panel.locator('[data-path-action="apply"]').click();
    await dialog.waitFor();
    await dialog.locator(`[data-path-action="${next}"]`).click();
  }
  await applyStart("b");
  await openMenu(true);
  assert.equal(await right.textContent(), "Open B path report");
  assert.equal(await left.textContent(), "Show Path for A…");
  await left.click();
  assert.equal(await page.locator("#pathSide").inputValue(), "left");
  await applyStart("a", "edit-query");
  await panel.locator("#pathDraft button").first().click();
  await page.locator("#pathDraftStatus").filter({ hasText: "Unapplied changes" }).waitFor();
  await openMenu(true);
  assert.match(await guide.innerText(), /either Show Path report/);
  assert.deepEqual(downloads, []);
  for (const [side, name, expected] of [[right, "B", /beta · right/], [left, "A", /alpha · left/]]) {
    await openMenu(true);
    await side.click();
    await dialog.waitFor();
    assert.match(await page.locator("#pathReportScope").textContent(), new RegExp("Compare " + name));
    const pending = page.waitForEvent("download");
    await dialog.locator('[data-path-action="export"]').click();
    const file = await pending;
    assert.match(await readFile(await file.path(), "utf8"), expected);
    await dialog.press("Escape");
    await dialog.waitFor({ state: "hidden" });
  }
  assert.equal(downloads.length, 2);
  assert.match(await page.locator("#pathDraftStatus").textContent(), /Unapplied changes/);
  await page.evaluate(() => {
    document.getElementById("pathReportDialog").showModal = function () {
      delete this.showModal;
      throw new Error("File report open failed", { cause: new Error("dialog unavailable") });
    };
  });
  await openMenu(true);
  await right.click();
  const { visible, entries } = await readFailureLog(page, "error", "File report open failed", 1);
  assert.equal(visible[0].operation, "show-path.report-open");
  assert.equal(visible[0].side, "right");
  assert.match(visible[0].error.stack, /File report open failed/);
  assert.equal(visible[0].error.cause.message, "dialog unavailable");
  assert.deepEqual(entries.filter(entry => entry.level === "error").map(entry => entry.details), visible);
  await page.locator("#compareButton").click();
  await page.locator('#compareButton[aria-pressed="false"]').waitFor();
  await openMenu(false);
}

await runInspectorCases({ run, viewport: { width: 1366, height: 768 } });
console.log("File opens the chosen Compare report and preserves drafts, export scope and failure details");
