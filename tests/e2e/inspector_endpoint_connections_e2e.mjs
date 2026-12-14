import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));

const source = `module top(input [7:0] a, input d, output [3:0] y, output z);
  BUF u(.A({a[7:6],a[2:1]}),.Y(y));
  wire n;
  BUF alias_gate(.A(d),.Y(n));
  assign z=n;
endmodule`;

async function reveal(control) {
  for (const menu of await control.locator("xpath=ancestor::details").all()) {
    if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
  }
}

async function closeSettings(page) {
  if (await page.locator("#settingsMenu").evaluate(element => element.open)) {
    await page.locator("#settingsMenu > summary").click();
  }
}

async function selectWholeSignal(page) {
  const search = page.locator("#searchInput");
  await search.fill("");
  await search.fill("a");
  await page.locator("#searchResults .search-result")
    .filter({ has: page.locator(".search-result-label", { hasText: /^a$/ }) })
    .filter({ has: page.locator(".search-result-kind", { hasText: /^net$/i }) })
    .locator("[data-search-index]").click();
  await page.locator("#searchResults").waitFor({ state: "hidden" });
  await page.locator('#selectionDetails [data-selection-label]').filter({ hasText: /^a\[7:0\]$/ }).waitFor();
}

async function checkDiscontinuousInput(page, mount, panel, mode) {
  const cell = mount.locator('[data-node-id="cell:u"]');
  const links = panel.locator('[data-selection-target-id="cell:u"]');
  const segments = [
    { left: 7, right: 6, terminals: ["A{3}", "A{2}"] },
    { left: 2, right: 1, terminals: ["A{1}", "A{0}"] }
  ];
  await selectWholeSignal(page);
  assert.equal(await links.count(), 4);
  for (const { left, right, terminals } of segments) {
    const name = `a[${left}:${right}]`;
    const link = panel.locator(`[data-selection-target-name="${name}"]`);
    assert.equal(await link.count(), 1, `${mode} must show each connected slice independently`);
    assert.equal(await link.innerText(), name);
    assert.deepEqual(JSON.parse(await link.getAttribute("data-selection-target-signal-range")),
      { signalId: "a", left, right });
    const row = link.locator("xpath=ancestor::tr[1]");
    assert.deepEqual(await row.locator('[data-selection-target-id="cell:u"]').evaluateAll(buttons =>
      buttons.map(button => button.dataset.selectionTargetTerminal)), terminals);
  }
  await panel.locator('[data-selection-target-name="a[2:1]"]').click();
  assert.equal(await page.locator("#selectionDetails [data-selection-label]").innerText(), "a[2:1]");
  const wires = mount.locator(".edge.is-selected");
  const selectedNets = new Set(await wires.evaluateAll(edges => edges.map(edge => edge.dataset.net)));
  for (const name of mode === "bus" ? ["a[2:1]"] : ["a[2]", "a[1]"]) assert.ok(selectedNets.has(name), name);
  for (const other of ["a[7:6]", "a[7]", "a[6]"]) assert.ok(!selectedNets.has(other), other);

  // The same physical A pin carries both logical terminals in Buses.
  // Bits must highlight just the clicked slot and its own incident net.
  for (const [terminal, bit] of [["A{3}", 7], ["A{0}", 1]]) {
    await selectWholeSignal(page);
    const marker = cell.locator(`circle[data-pin-terminal="${mode === "bus" ? "A" : terminal}"]`);
    const appearance = () => marker.evaluate(element => {
      const { fill, stroke, opacity } = getComputedStyle(element);
      return { fill, stroke, opacity };
    });
    const before = await appearance();
    await links.and(page.locator(`[data-selection-target-terminal="${terminal}"]`)).click();
    await mount.locator('[data-node-id="cell:u"].is-selected').waitFor();
    assert.deepEqual(await cell.locator("circle.is-selected").evaluateAll(markers =>
      markers.map(marker => marker.dataset.pinTerminal)), [mode === "bus" ? "A" : terminal]);
    const selected = await appearance();
    assert.notEqual(selected.fill, before.fill, `${mode} ${terminal} selected pin fill`);
    assert.notEqual(selected.stroke, before.stroke, `${mode} ${terminal} selected pin outline`);
    assert.equal(selected.opacity, "1");
    const status = await page.locator("#statusBar").innerText();
    assert.ok(status.includes(terminal));
    assert.equal(status.includes("shared pin A"), mode === "bus");
    const nets = new Set(await wires.evaluateAll(edges => edges.map(edge => edge.dataset.net)));
    if (mode === "bits") assert.deepEqual([...nets], [`a[${bit}]`]);
    else assert.ok([...nets].some(name => name.startsWith("bus-join:")), "The shared input must be highlighted");
  }
}

async function checkAlias(page, mount, panel, visible) {
  const toggle = page.locator("#showAliasesInput");
  if (await toggle.isChecked() !== visible) {
    await reveal(toggle);
    await toggle.setChecked(visible);
    await mount.locator('[data-kind="assign"]').waitFor({ state: visible ? "visible" : "detached" });
    await closeSettings(page);
  }
  await page.locator("#fitButton").click();
  await mount.locator('[data-node-id="cell:alias_gate"] .node-shape').click();
  const net = visible ? "n" : "z";
  const peer = visible ? "assign:z:n" : "output:z";
  const link = panel.locator(`[data-selection-target-name="${net}"]`);
  await link.waitFor();
  assert.equal(await panel.locator(`[data-selection-target-id="${peer}"]`).count(), 1);
  await link.click();
  await mount.locator(`.edge.is-selected[data-net="${net}"]`).first().waitFor();
  assert.equal(await panel.locator(`[data-selection-target-id="${peer}"]`).count(), 1);
  await panel.locator('[data-selection-target-id="cell:alias_gate"][data-selection-target-terminal="Y"]').click();
  await mount.locator('[data-node-id="cell:alias_gate"].is-selected circle.is-selected[data-pin-terminal="Y"]').waitFor();
}

const result = await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.stack));
  const entry = new URL(url);
  entry.searchParams.set("renderer", "svg");
  await page.goto(entry.href);
  const mount = page.locator("#schematicMount");
  const panel = page.locator("#selectionDetails [data-object-connections]");
  await mount.locator("svg").waitFor();
  await page.locator("#fileInput").setInputFiles({
    name: "endpoints.v", mimeType: "text/plain", buffer: Buffer.from(source)
  });
  await mount.locator('[data-node-id="cell:u"]').waitFor();
  const control = page.locator("#netlistConnectionModeSelect");
  for (const mode of ["bus", "bits"]) {
    if (mode === "bits") {
      await reveal(control);
      await control.selectOption(mode);
      await mount.locator('[data-kind="input"][data-label="a[7]"]').waitFor();
      await closeSettings(page);
    }
    assert.equal(await control.inputValue(), mode);
    await checkDiscontinuousInput(page, mount, panel, mode);
    for (const visible of [false, true]) await checkAlias(page, mount, panel, visible);
  }
  assert.deepEqual(errors, []);
  return { modes: ["bus", "bits"], slices: 2, terminals: ["A{3}", "A{0}"], aliases: ["hidden", "shown"] };
}, { root, chromium, executablePath: process.env.NGB_CHROME || process.env.NGB_BROWSER_PATH });

console.log(JSON.stringify(result));
