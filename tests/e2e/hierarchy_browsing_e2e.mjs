import assert from "node:assert/strict";
import { importDesign, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

async function siblings({page}) {
  const instances = Array.from({length:2000}, (_, i) => "leaf u" + i + "();").join("\n");
  await importDesign(page, "tree.v", "module top();\n" + instances +
    "\nendmodule\nmodule leaf(input a,output y); BUF g(.A(a),.Y(y)); endmodule");
  const filter = page.locator("#moduleHierarchyFilter"), tree = page.locator("#moduleHierarchyTree");
  const row = name => tree.locator('[data-module-hierarchy-path="' + name + '"]');
  await row("u1998").waitFor({state:"attached"});
  await filter.fill("u1999");
  await tree.getByText("No matching module or instance").waitFor();
  await tree.getByText(/Only listed instances/).waitFor();
  await page.locator("#searchInput").evaluate(input => {
    input.focus = () => {
      delete input.focus;
      throw new Error("hierarchy search focus unavailable");
    };
  });
  await tree.locator("[data-hierarchy-search]").click();
  const { visible: [failure], entries } = await readFailureLog(page, "error", "hierarchy.search-failed", 1);
  assert.equal(failure.operation, "navigation.hierarchy");
  assert.match(failure.error.stack, /hierarchy search focus unavailable/);
  assert.deepEqual(entries.filter(row => row.details?.code === "hierarchy.search-failed").map(row => row.details), [failure]);
  assert.equal(await page.locator("#searchInput").inputValue(), "");
  await tree.locator("[data-hierarchy-search]").click();
  assert.equal(await page.locator("#searchInput").inputValue(), "u1999");
  await page.locator('#searchResults [data-search-index="0"]').filter({hasText:"u1999"}).waitFor();
  await page.keyboard.press("Escape");
  await filter.fill("u19");
  const first = await row("u19").elementHandle();
  await row("u19").press("Enter");
  await tree.locator('[aria-current="page"][data-module-hierarchy-path="u19"]').waitFor();
  assert.equal(await first.evaluate(node => node === document.activeElement), true);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.dataset.moduleHierarchyPath), "u190");
  await page.keyboard.press("Enter");
  await tree.locator('[aria-current="page"][data-module-hierarchy-path="u190"]').waitFor();
  assert.equal(await filter.inputValue(), "u19");
  await filter.evaluate(input => {
    input.dispatchEvent(new CompositionEvent("compositionstart"));
    input.value = "no_match";
    input.dispatchEvent(new InputEvent("input", {isComposing:true}));
  });
  assert.ok(await row("u190").isVisible());
  await filter.dispatchEvent("compositionend");
  assert.equal(await row("u190").isVisible(), false);
  await filter.fill("u1998");
  await row("u1998").click();
  await tree.locator('[aria-current="page"][data-module-hierarchy-path="u1998"]').waitFor();
  assert.ok(await first.evaluate(node => node.isConnected));
  await page.setViewportSize({ width: 1024, height: 640 });
  const toggle = page.locator("#toggleNavigatorButton");
  if (!await filter.isVisible()) await toggle.press("Enter");
  await filter.focus();
  await page.keyboard.press("Escape");
  await filter.waitFor({state:"hidden"});
  await toggle.press("Enter");
  await filter.waitFor();
  assert.equal(await filter.inputValue(), "u1998");
  assert.equal(await row("u1998").getAttribute("aria-current"), "page");
  await page.setViewportSize({ width: 1650, height: 900 });
  if (!await filter.isVisible()) await toggle.press("Enter");
  await filter.fill("");
  await row("u1998").scrollIntoViewIfNeeded();
  await row("u1998").click();
  await importDesign(page, "next.v", "module next(input a,output y); BUF kept(.A(a),.Y(y)); endmodule");
  await tree.locator('[data-module-hierarchy-name="next"]').waitFor();
  assert.equal(await first.evaluate(node => node.isConnected), false);
}

await runInspectorCases({run:siblings, viewport:{width:1650,height:900}});
console.log("Hierarchy coverage, IME, sibling focus, retained rows and document replacement passed");
