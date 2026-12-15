import assert from "node:assert/strict";
import { importDesign, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

async function setup(page) {
  await page.route("**/src/ui/netlist_reconvergence_panel.js", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("function wireRow(scope, id) {", `$&
      if (window.breakWire) throw new Error("Cannot read wire", { cause: new Error("wire data") });`);
    await route.fulfill({ response, body });
  });
}
async function run({ page, mount }) {
  const chain = Array.from({ length: 14 }, (_, i) =>
    `wire q${i}; BUF b${i}(.A(${i ? "q" + (i - 1) : "s"}),.Y(q${i}));`).join("\n");
  await importDesign(page, "chain.v", "module chain(input s,output z);" + chain + " NAND2 m(.A(s),.B(q13),.Y(z)); endmodule");
  await mount.locator('[data-node-id="cell:b13"]').waitFor();
  await page.locator('[data-nav-tab="analysis"]').click();
  const camera = () => mount.locator(".schematic-content").getAttribute("transform");
  const result = page.locator("#netlistAnalysis [data-recon-result]");
  await result.first().waitFor();
  const before = await camera();
  await result.first().click();
  const detail = page.locator("#netlistAnalysisDetail");
  const toggle = detail.locator('[data-recon-action="toggle-union"]');
  await toggle.waitFor();
  const long = detail.locator("[data-path-branch]").filter({hasText:"15 edges"});
  await long.waitFor();
  const command = (ref, n) => page.evaluate(async ({ ref, n }) => {
    const { createPanelCommands } = await import("/src/app/remote_panel_commands.js");
    const execute = createPanelCommands({document, context: () => ({mode:"Single"})});
    return execute({name:"ui page",args:[ref,String(n)]});
  }, {ref,n});
  const ref = "analysis-path" + await long.getAttribute("data-path-branch");
  assert.deepEqual(await command(ref, 2), { list: ref, page: 2 });
  await long.locator('[data-list-index="12"]').waitFor();
  const read = () => long.locator(".recon-wire").allTextContents();
  const wires = await read();
  assert.ok(wires.length >= 3);
  await page.evaluate(() => { window.breakWire = true; });
  const filter = long.locator("[data-list-filter]");
  await filter.fill("q1");
  const retry = long.locator("[data-list-retry]");
  await retry.waitFor();
  await retry.click();
  assert.deepEqual(await read(), wires);
  await page.evaluate(() => { window.breakWire = false; });
  await retry.click();
  await retry.waitFor({state:"hidden"});
  await filter.fill("");
  await toggle.click();
  assert.deepEqual(await command("analysis-detail", 2), {list:"analysis-detail",page:2});
  const union = detail.locator('[data-recon-list="detail"]');
  assert.ok(await union.locator('[data-list-index="12"]').isVisible());
  assert.equal(await camera(), before);
  const { visible, entries } = await readFailureLog(page, "error", "reconvergence.list.failed", 1);
  assert.equal(visible[0].ref, ref);
  assert.equal(visible[0].side, "single");
  assert.ok(visible[0].viewScopeId && visible[0].resultId && visible[0].documentId);
  assert.equal(visible[0].error.cause.message, "wire data");
  assert.deepEqual(entries.filter(row => row.details?.operation === "reconvergence.list").map(row => row.details), visible);
}
await runInspectorCases({ setup, run, viewport: { width: 1600, height: 720 } });
