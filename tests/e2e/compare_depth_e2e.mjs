import assert from "node:assert/strict";
import { importDesign, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

const source = `
module left(input x,output y); wire p,q,s; BUF keep(.A(x),.Y(y));
  INV n1(.A(q),.Y(p)); INV n2(.A(p),.Y(q)); BUF n3(.A(p),.Y(s)); endmodule
module left_copy(input x,output y); wire p,q,s; BUF keep(.A(x),.Y(y));
  INV n2(.A(p),.Y(q)); INV n1(.A(q),.Y(p)); BUF n3(.A(p),.Y(s)); endmodule
module straight(input x,output y); BUF keep(.A(x),.Y(y)); endmodule`;

async function setup(page) {
  await page.route("**/src/analysis/moduleCompare.js", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("export function analyzeGraphStats(graph) {",
      '$&\n  if (globalThis.failStats) throw new Error("Compare stats unavailable", { cause: new Error("Edge read failed") });');
    await route.fulfill({ response, body });
  });
}

async function run({ page }) {
  const stats = page.locator("#designStats");
  const right = page.locator("#rightModuleSelect");
  await importDesign(page, "feedback.v", source);
  await page.locator('#schematicMount [data-node-id="cell:n1"]').waitFor();
  await page.locator("#compareButton").click();
  await page.locator("#statusBar").filter({ hasText: "Compare ready" }).waitFor();
  await page.locator("#designTab").click();
  await stats.getByText("Cycle / Cycle", { exact: true }).waitFor();
  const value = label => stats.getByText(label, { exact: true }).evaluate(el => el.nextElementSibling.textContent);
  assert.equal(await value("Depth delta"), "—");
  assert.equal(await value("Max fanout A/B"), "2 / 2");
  assert.equal(await right.inputValue(), "left_copy");
  const change = async () => {
    await right.selectOption("straight");
    await page.locator("#applyCompareButton").click();
  };
  await page.evaluate(() => { globalThis.failStats = true; });
  await change();
  await page.locator("#processLogList li.level-error").filter({ hasText: "Compare stats unavailable" }).waitFor();
  assert.equal(await value("Depth A/B"), "Cycle / Cycle");
  assert.equal(await right.inputValue(), "left_copy");
  const { visible, entries } = await readFailureLog(page, "error", "Compare stats unavailable", 1);
  assert.deepEqual(entries.filter(row => row.level === "error").map(row => row.details), visible);
  const [details] = visible;
  assert.equal(details.operation, "render.mount");
  assert.equal(details.code, "render.mount-failed");
  assert.equal(details.rightModule, "straight");
  assert.equal(details.error.cause.message, "Edge read failed");
  assert.ok(details.activityId && details.documentId && details.error.stack);
  await page.evaluate(() => { globalThis.failStats = false; });
  await change();
  await stats.getByText("Cycle / 1", { exact: true }).waitFor();
  assert.equal(await value("Depth delta"), "—");
}

await runInspectorCases({ setup, run, viewport: { width: 1840, height: 900 } });
console.log("Compare depth, feedback, retained analysis and failure JSONL passed");
