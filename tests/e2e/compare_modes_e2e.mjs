import assert from "node:assert/strict";
import { importDesign, runInspectorCases } from "./inspector_test_helpers.mjs";

const top = "pipeline_" + "stage_".repeat(18);
const peer = "candidate_" + "branch_".repeat(18);
const block = name => `module ${name}(input a, output y);
  leaf ${name}_instance(.a(a), .y(y)); endmodule`;
const source = block(top) + "\n" + block(peer) + "\nmodule leaf(input a, output y); BUF u(.A(a),.Y(y)); endmodule";

async function check({ page }) {
  await importDesign(page, "long_names.v", source);
  await page.locator('#schematicMount [data-node-id="cell:' + top + '_instance"]').waitFor();
  await page.locator("#compareButton").click();
  await page.locator("#leftModuleSelect").selectOption(top);
  await page.locator("#rightModuleSelect").selectOption(peer);
  await page.locator("#applyCompareButton").click();
  const detail = page.locator("#workspaceMode");
  const summary = page.locator("#workspaceModeSummary");
  await page.locator('#rightSchematicMount [data-node-id="cell:' + peer + '_instance"]').waitFor();
  await page.locator("#workspaceMode").filter({ hasText: "A: Whole · B: Whole" }).waitFor({ state: "attached" });
  assert.equal(await summary.textContent({ timeout: 2000 }), "A/B · Whole");
  await page.locator("#overviewTargetSelect").selectOption("left");
  await page.locator("#overviewViewButton").click();
  const mode = "A: Hierarchy Overview · B: Whole";
  await detail.filter({ hasText: mode }).waitFor({ state: "attached" });
  await page.locator("#rightModuleSelect").selectOption("leaf");
  await page.locator("#compareDraftStatus").filter({ hasText: "Not applied" }).waitFor();
  const group = page.getByRole("group", { name: mode, exact: true });
  for (const width of [760, 1024, 1280, 1366, 1600]) {
    await page.setViewportSize({ width, height: 640 });
    await page.mouse.move(5, 600);
    await page.locator("#wholeViewButton").focus();
    await page.keyboard.press("Shift+Tab");
    assert.ok(await group.evaluate(el => document.activeElement === el));
    await detail.waitFor();
    assert.equal(await detail.textContent(), mode);
    assert.equal(await page.locator("#workspaceTitle").getAttribute("title"), top + " / " + peer);
    const broken = await page.evaluate(() => {
      const ids = ["applyCompareButton", "fitButton", "workspaceMode", "workspaceModeSummary", "compareDraftStatus"];
      return ids.filter(id => {
        const el = document.getElementById(id), rect = el.getBoundingClientRect();
        const center = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return !rect.width || rect.left < 0 || rect.right > innerWidth || el.scrollWidth > el.clientWidth + 1 ||
          id.endsWith("Button") && !el.contains(center);
      }).concat(document.documentElement.scrollWidth > innerWidth ? ["body"] : []);
    });
    assert.deepEqual(broken, [], `Overflow or blocked controls at ${width}: ${broken}`);
    await page.keyboard.press("Tab");
    await detail.waitFor({ state: "hidden" });
    await group.hover();
    await detail.waitFor();
    await page.mouse.move(5, 600);
    await detail.waitFor({ state: "hidden" });
    await page.locator("#fitButton").click({ trial: true });
    await page.locator("#applyCompareButton").click({ trial: true });
  }
  await page.locator("#applyCompareButton").click();
  await page.locator("#compareDraftStatus").waitFor({ state: "hidden" });
  await page.locator("#fitButton").click();
}

await runInspectorCases({ run: check });
console.log("Applied Compare modes, long names, keyboard, hover, draft and toolbar verified at five widths");
