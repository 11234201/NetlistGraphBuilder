import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { importDesign, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

async function download(page, id) {
  await page.locator("#fileMenu > summary").click();
  const waiting = page.waitForEvent("download");
  await page.locator(id).click();
  return readFile(await (await waiting).path(), "utf8");
}

await runInspectorCases({ async run({ page, mount, inspector }) {
  await importDesign(page, "colon.v", "module Top(input a,output y,z); " +
    "Leaf u(.a(a),.y(y)); Leaf \\u:Leaf (.a(a),.y(z)); endmodule " +
    "module Leaf(input a,output y); BUF g(.A(a),.Z(y)); endmodule");
  const status = page.locator("#statusBar");
  await status.filter({ hasText: "Loaded colon.v" }).waitFor();
  const points = { "u/g/Z": { slack: -1 }, "u:Leaf/g/Z": { slack: -9 } };
  const load = async name => {
    await page.locator("#timingInput").setInputFiles({ name, mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({ module: "Top", unit: "ns", points })) });
    await status.filter({ hasText: "Loaded timing " + name }).waitFor();
  };
  await load("slack.json");
  const cell = mount.locator('[data-node-id="cell:g"]');
  for (const [instance, slack] of [["u:Leaf", "-9.000"], ["u", "-1.000"]]) {
    if (!await page.locator("#navigatorPanel").isVisible()) await page.locator("#toggleNavigatorButton").click();
    await page.locator('[data-nav-tab="hierarchy"]').click();
    if (!await page.locator("#moduleHierarchyFilter").isVisible()) await page.locator("#moduleHierarchySummary").click();
    await page.locator('[data-module-hierarchy-path="' + instance + '"]').click();
    await page.waitForFunction(id => document.querySelector("#moduleHierarchyCurrent").textContent === "Leaf @ " + id, instance);
    const golden = JSON.parse(await download(page, "#saveGoldenButton"));
    assert.deepEqual(golden.layoutOptions.display.occurrenceContext, { rootModuleName: "Top", occurrencePath: [instance] });
    const badge = await cell.locator(".timing-badge").textContent();
    assert.ok(badge.includes(slack), instance + " expected " + slack + ", received " + badge);
    await cell.locator(".node-shape").first().click();
    await inspector.locator('[data-inspector-tab="timing"]').click();
    const row = inspector.locator(".timing-table tbody tr");
    assert.equal(await row.locator(".timing-pin-name").innerText(), "Z");
    assert.ok((await row.innerText()).includes(slack));
    assert.ok((await download(page, "#exportSvgButton")).includes(slack));
  }
  points["u/g/Z"].kind = "port";
  points["u/a"] = { kind: "pin", slack: -2 };
  await load("compatibility.json");
  const { visible, entries } = await readFailureLog(page, "info", "kindFallbacks", 1);
  const [details] = visible;
  assert.equal(details.operation, "timing.match");
  assert.equal(details.occurrencePath, "u");
  assert.equal(details.kindFallbacks.pinToPort, 1);
  assert.equal(details.kindFallbacks.portToPin, 1);
  assert.deepEqual(entries.filter(item => item.details?.kindFallbacks).map(item => item.details), visible);
  const paths = entries.filter(item => item.details?.operation === "timing.match" &&
    item.details.moduleName === "Leaf" && item.details.fileName === "slack.json");
  assert.deepEqual(paths.map(item => item.details.occurrencePath), ["u:Leaf", "u"]);
} });
console.log("Verified distinct instance slack in badges, Inspector, SVG, Golden, timing diagnostics and JSONL");
