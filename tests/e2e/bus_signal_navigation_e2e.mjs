import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { changeSetting, importDesign, runInspectorCases } from "./inspector_test_helpers.mjs";

const source = await readFile(new URL("../fixtures/multibit/identity_a.v", import.meta.url), "utf8");

async function open({ page, mount }, text) {
  await importDesign(page, "bus_navigation.v", text);
  await page.locator("#statusBar").filter({ hasText: "Loaded bus_navigation.v:" }).waitFor();
  await mount.locator('.node.bus-adapter.split [data-bus-common-net]').first().waitFor({ state: "attached" });
  await page.locator("#fitButton").click();
  await page.evaluate(() => {
    window.copies = [];
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => window.copies.push(text) } });
  });
}

async function copy({ page, inspector }) {
  await inspector.locator("[data-inspector-summary] [data-inspector-copy]").click();
  const values = await page.evaluate(() => window.copies.splice(0));
  assert.equal(values.length, 1);
  return values[0];
}

async function search(page, name, { side, add = false } = {}) {
  const input = page.locator("#searchInput");
  await input.fill("");
  await input.fill(name);
  let matches = page.locator(".search-result").filter({ has: page.getByText(name, { exact: true }) })
    .filter({ has: page.locator(".search-result-kind", { hasText: /net$/ }) });
  if (side) matches = matches.filter({ has: page.locator(`[data-search-side="${side}"]`) });
  if (add) await matches.locator("[data-search-actions]").click();
  await matches.locator(add ? "[data-search-add-index]" : ".search-result-main").click();
  await page.locator("#searchResults").waitFor({ state: "hidden" });
}

async function selection({ inspector, mount }, expected, scope = "Single · t") {
  const summary = inspector.locator("[data-inspector-summary]");
  await summary.locator("[data-selection-label]").filter({ hasText: expected }).waitFor();
  assert.equal(await summary.locator("[data-selection-label]").innerText(), expected);
  assert.equal(await summary.locator(".inspector-object-scope").innerText(), scope);
  const selected = await mount.locator(".edge.is-selected").evaluateAll(edges => edges.map(edge => edge.dataset.net));
  assert.ok(selected.includes("y[7:4]"), `Missing sum branch for ${expected}: ${selected}`);
  assert.ok(!selected.some(net => ["y[3:0]", "c[3:0]", "c"].includes(net)), `The c branch is outside ${expected}`);
  return selected;
}

async function single(context) {
  const { page, mount } = context;
  await open(context, source);
  const lead = mount.locator(".node.bus-adapter.split [data-bus-common-net] .bus-adapter-lead");
  const point = await lead.evaluate(line => {
    const center = line.getPointAtLength(line.getTotalLength() / 2).matrixTransform(line.getScreenCTM());
    return { x: center.x, y: center.y };
  });
  await page.mouse.click(point.x, point.y);
  const name = await copy(context);
  assert.equal(name, "sum[7:0]");
  await search(page, name);
  const selected = await selection(context, name);
  assert.ok(selected.some(net => net.startsWith("bus-split:")));
  await search(page, "sum[7:4]");
  assert.equal(await context.inspector.locator("[data-selection-label]").innerText(), "sum[7:4]");
  const unused = await mount.locator(".edge.is-selected").evaluateAll(edges => edges.map(edge => edge.dataset.net));
  assert.ok(unused.length && unused.every(net => net.startsWith("bus-split:")));
  await search(page, "sum[3:0]");
  await selection(context, "sum[3:0]");
  assert.equal(await copy(context), "sum[3:0]");
  await search(page, "sum[3:0]", { add: true });
  await page.locator("#statusBar").filter({ hasText: /Added sum\[3:0\]/ }).waitFor();
  await selection(context, "sum[3:0]");
  await page.locator("#moduleBackButton").click();
  await page.locator("#workspaceMode").filter({ hasText: "Whole" }).waitFor();
  await mount.locator('.edge[data-net="y[3:0]"]').first().waitFor({ state: "attached" });
  await selection(context, "sum[3:0]");
  await page.locator("#moduleForwardButton").click();
  await page.locator("#workspaceMode").filter({ hasText: "Focused" }).waitFor();
  await selection(context, "sum[3:0]");
  assert.equal(await page.locator("#focusedRootCount").innerText(), "1");
  console.log("Single bus source search and Focused history passed");
}

async function bits(context) {
  const { page, mount } = context;
  await open(context, source);
  await search(page, "sum[3:0]");
  await selection(context, "sum[3:0]");
  const control = page.locator("#netlistConnectionModeSelect");
  await changeSetting(control, async () => {
    await control.selectOption("bits");
    await mount.locator('[data-kind="output"][data-label="y[7]"]').waitFor();
  });
  assert.equal(await context.inspector.locator("[data-selection-label]").innerText(), "sum[3:0]");
  // A routed edge can be painted by several SVG wire fragments.
  const selected = await mount.locator(".edge.is-selected").evaluateAll(edges => [...new Set(edges.map(edge => edge.dataset.net))].sort());
  assert.deepEqual(selected, ["y[4]", "y[5]", "y[6]", "y[7]"]);
  console.log("Bits source search selects only the matching destination positions");
}

async function unused(context) {
  const { page, mount } = context;
  await open(context, source);
  await search(page, "sum[7:4]");
  const control = page.locator("#netlistConnectionModeSelect");
  await changeSetting(control, async () => {
    await control.selectOption("bits");
    await mount.locator('[data-kind="output"][data-label="y[7]"]').waitFor();
  });
  assert.equal(await context.inspector.locator("[data-selection-label]").count(), 0);
  assert.equal(await mount.locator(".edge.is-selected").count(), 0);
  console.log("Bits clears the selection of unused carrier positions");
}

async function escaped(context) {
  const text = source.replace(/\bsum\b/g, () => String.raw`\esc/path[0] `);
  await open(context, text);
  const query = String.raw`\esc/path[0] [3:0]`;
  await search(context.page, query);
  await selection(context, query);
  assert.equal(await copy(context), query);
  console.log("Escaped signal range search passed");
}

async function compare(context) {
  const { page } = context;
  await open(context, source + "\n" + source.replace("module t(", "module other("));
  await page.locator("#compareButton").click();
  await page.locator("#leftModuleSelect").selectOption("t");
  await page.locator("#rightModuleSelect").selectOption("other");
  await page.locator("#applyCompareButton").click();
  await page.locator("#statusBar").filter({ hasText: "Compare ready" }).waitFor();
  for (const [side, scope] of [["right", "B · Compare · other"], ["left", "A · Compare · t"]]) {
    await search(page, "sum[3:0]", { side });
    await selection({ ...context, mount: page.locator(`#${side}SchematicMount`) }, "sum[3:0]", scope);
    assert.equal(await copy(context), "sum[3:0]");
  }
  console.log("Compare side-specific signal range search passed");
}

await runInspectorCases({ run: single }, { run: bits }, { run: unused }, { run: compare }, { run: escaped });
