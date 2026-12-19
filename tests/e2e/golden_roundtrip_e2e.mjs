import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { importDesign, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

async function download(page, selector) {
  if (!await page.locator("#fileMenu").evaluate(menu => menu.open)) await page.locator("#fileMenu > summary").click();
  const pending = page.waitForEvent("download");
  await page.locator(selector).click();
  return readFile(await (await pending).path());
}

async function save(page) {
  const buffer = await download(page, "#saveGoldenButton");
  return { buffer, golden: JSON.parse(buffer) };
}

async function load(page, buffer, success = true) {
  await page.locator("#goldenInput").setInputFiles({ name: "roundtrip.json", mimeType: "application/json", buffer });
  const status = page.locator("#statusBar").filter({ hasText: /(?:Loaded Golden|Load failed) roundtrip\.json/ });
  await status.waitFor();
  assert.match(await status.textContent(), success ? /Loaded Golden/ : /Load failed/);
}

async function roundtrip(page, snapshot) {
  await load(page, snapshot.buffer);
  const { golden } = await save(page);
  assert.ok(golden.sourceIdentity?.fingerprint && golden.documentId && golden.unitId);
  assert.deepEqual(golden, snapshot.golden);
}

async function openLarge(page, cells) {
  await importDesign(page, "large.v", "module top(input a,output y);" + cells + " endmodule " +
    "module leaf(input a,output y); BUF g(.A(a),.Y(y)); endmodule");
  await page.locator("#statusBar").filter({ hasText: "Loaded large.v" }).waitFor();
  await page.locator("#workspaceMode").filter({ hasText: "Search-first" }).waitFor();
}

async function searchFirst({ page, mount }) {
  await openLarge(page, Array.from({ length: 510 }, (_, i) => `wire w${i}; BUF u${i}(.A(a),.Y(w${i}));`).join(""));
  const snapshot = await save(page);
  assert.equal(snapshot.golden.layoutOptions.display.viewMode, "search-first");
  assert.deepEqual(snapshot.golden.nodes, []);
  await roundtrip(page, snapshot);
  assert.equal(await mount.locator(".node").count(), 0);
  assert.ok(await page.locator("#exportSvgButton").isDisabled());
  await page.locator("#fileMenu > summary").click();
  await page.locator("#searchFirstSvgHint").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("#searchInput").fill("u509");
  await page.locator("#searchResults [data-search-index]").first().click();
  await mount.locator('[data-node-id="cell:u509"]').waitFor();
  const svg = (await download(page, "#exportSvgButton")).toString();
  assert.ok(await page.evaluate(svg => Boolean(new DOMParser().parseFromString(svg, "image/svg+xml")
    .querySelector('[data-node-id="cell:u509"]')), svg));
}

async function beyondTree({ page, mount }) {
  await openLarge(page, Array.from({ length: 2000 }, (_, i) => `leaf u${i}(.a(a),.y(${i === 1999 ? "y" : ""}));`).join(""));
  await page.locator("#searchInput").fill("u1999");
  await page.locator("#searchResults [data-search-index]").first().click();
  await mount.locator('[data-node-id="cell:u1999"] circle[data-pin-name="y"]').dblclick();
  await mount.locator('[data-node-id="cell:g"]').waitFor();
  const snapshot = await save(page);
  assert.deepEqual(snapshot.golden.layoutOptions.display.occurrenceContext, { rootModuleName: "top", occurrencePath: ["u1999"] });
  await roundtrip(page, snapshot);
  snapshot.golden.layoutOptions.display.occurrenceContext.occurrencePath = ["u2000"];
  await load(page, Buffer.from(JSON.stringify(snapshot.golden)), false);
  assert.equal(await page.locator("#moduleHierarchyCurrent").textContent(), "leaf @ u1999");
  const { visible: [failure], entries } = await readFailureLog(page, "error", "Golden occurrence is unavailable", 1);
  assert.equal(failure.operation, "import.golden");
  assert.equal(failure.code, "OCCURRENCE_NOT_FOUND");
  assert.equal(failure.recovery, "retained-previous-view");
  assert.match(failure.error.stack, /resolveLayoutGoldenModule/);
  assert.deepEqual(entries.filter(row => row.details?.code === failure.code).map(row => row.details), [failure]);
}

async function definition({ page, mount }) {
  await importDesign(page, "child.v", "module child(input a,output y); BUF g(.A(a),.Y(y)); endmodule " +
    "module top(input a,output x,y); child u0(.a(a),.y(x)); child u1(.a(a),.y(y)); endmodule");
  const cell = mount.locator('[data-node-id="cell:g"]');
  await cell.waitFor();
  const points = { "u0/g/Y": { slack: -1 }, "u1/g/Y": { slack: -9 } };
  await page.locator("#timingInput").setInputFiles({ name: "paths.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ module: "top", unit: "ns", points })) });
  await page.locator("#statusBar").filter({ hasText: "Loaded timing paths.json" }).waitFor();
  const checkSelection = async path => {
    await cell.locator(".node-shape").click();
    await page.waitForFunction(path => {
      const ref = JSON.parse(sessionStorage.getItem("netlistGraphBuilder.session.v2"))?.selectedObjectRef;
      return ref?.unitId === "child" && ref.localId === "g" &&
        JSON.stringify(ref.occurrencePath || []) === JSON.stringify(path);
    }, path);
  };
  const template = await save(page);
  assert.ok(!template.golden.layoutOptions.display.occurrenceContext);
  if (!await page.locator("#moduleHierarchyMenu").evaluate(menu => menu.open)) await page.locator("#moduleHierarchySummary").click();
  await page.locator('[data-module-hierarchy-path="u1"]').click();
  const label = page.locator("#moduleHierarchyCurrent");
  await label.filter({ hasText: "child @ u1" }).waitFor();
  const instance = await save(page);
  assert.deepEqual(instance.golden.layoutOptions.display.occurrenceContext, { rootModuleName: "top", occurrencePath: ["u1"] });
  assert.match(await cell.textContent(), /-9\.000/);
  await checkSelection(["u1"]);
  await roundtrip(page, template);
  assert.equal(await label.textContent(), "child");
  assert.doesNotMatch(await cell.textContent(), /-9\.000|-1\.000/);
  assert.equal(await mount.locator(".node.is-selected").count(), 0);
  await page.locator("#moduleBackButton").click();
  await label.filter({ hasText: "child @ u1" }).waitFor();
  await page.locator("#moduleForwardButton").click();
  await label.filter({ hasText: /^child$/ }).waitFor();
  await checkSelection([]);
  const port = mount.locator('[data-port-name="y"] .node-shape');
  await port.dblclick();
  const chooser = page.getByRole("dialog", { name: "Choose a parent occurrence" });
  await chooser.waitFor();
  await page.keyboard.press("Escape");
  await chooser.waitFor({ state: "hidden" });
  await roundtrip(page, instance);
  assert.equal(await label.textContent(), "child @ u1");
  assert.match(await cell.textContent(), /-9\.000/);
  await checkSelection(["u1"]);
  instance.golden.layoutOptions.display.occurrenceContext.occurrencePath = "u1";
  await load(page, Buffer.from(JSON.stringify(instance.golden)), false);
  const { visible: [failure], entries } = await readFailureLog(page, "error", "Invalid Golden occurrence path", 1);
  assert.equal(failure.operation, "import.golden");
  assert.equal(failure.code, "INVALID_GOLDEN_OCCURRENCE");
  assert.equal(failure.recovery, "retained-previous-view");
  assert.match(failure.error.stack, /readGoldenOccurrence/);
  assert.deepEqual(entries.filter(row => row.details?.code === failure.code).map(row => row.details), [failure]);
  assert.equal(await label.textContent(), "child @ u1");
  assert.match(await cell.getAttribute("class"), /is-selected/);
  await port.dblclick();
  await mount.locator('[data-node-id="cell:u1"] circle[data-pin-name="y"].is-selected').waitFor();
}

await runInspectorCases({ run: searchFirst }, { run: beyondTree }, { run: definition, viewport: { width: 1650, height: 900 } });
console.log("Golden download, reload and re-export verified for Search-first, late instance and definition navigation");
