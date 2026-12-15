import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { compactViewport, importDesign, macro, runInspectorCases } from "./inspector_test_helpers.mjs";

const dir = "dc_runs/list_trace";
await mkdir(dir, { recursive: true });

async function trace({ page, mount, inspector }) {
  const shot = name => page.screenshot({ path: dir + "/" + name + ".png" });
  const commands = (name, args = []) => page.evaluate(async command => {
    const { createPanelCommands } = await import("/src/app/remote_panel_commands.js");
    return createPanelCommands({ document, context: () => ({ mode: "Netlist" }) })(command);
  }, { name, args });
  await importDesign(page, "pins.v", macro(206).replace(".P100(a)", ".P100({a[1],a[1]})"));
  const node = mount.locator('[data-node-id="cell:one206"] .node-shape').first();
  await node.waitFor();
  await page.locator("#fitButton").click();
  const selectStart = performance.now();
  await node.click();
  const host = inspector.locator('[data-inspection-list="pin-signals"]');
  const rows = host.locator(".pin-signal-table > tbody > tr:has(th code)");
  await rows.first().waitFor();
  const selectMs = performance.now() - selectStart;
  const pins = new Map(), timings = [];
  const controls = async () => (await commands("ui controls")).find(x => x.ref === "pin-signals" && x.command === "ui page");
  const initial = await controls();
  assert.equal(initial.pages, 3);
  const mounted = await rows.count();
  const next = async number => {
    const started = performance.now();
    const result = await commands("ui page", ["pin-signals", String(number)]);
    assert.deepEqual(result, { list: "pin-signals", page: number });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    timings.push(performance.now() - started);
    assert.equal((await controls()).page, number);
  };
  const capture = async () => {
    const items = await rows.evaluateAll(rows => rows.map(row => [
      row.querySelector("th code").textContent, row.textContent.trim(),
      [...row.querySelectorAll("[data-selection-target-id]")].map(link => link.dataset.selectionTargetId)
    ]));
    let previous;
    for (const [pin, ...info] of items) {
      const position = pin === "Y" ? 205 : Number(pin.slice(1));
      if (previous !== undefined) assert.equal(position, previous + 1, "Pins must be contiguous");
      previous = position;
      if (pins.has(pin)) assert.deepEqual(pins.get(pin), info);
      pins.set(pin, info);
    }
    return items;
  };
  await capture();
  await next(2);
  const go = host.locator("[data-list-go]").first();
  if (await go.count()) {
    await go.fill("100");
    await go.press("Enter");
  }
  await shot("netlist");
  await capture();
  await next(3);
  await capture();
  for (let i = 0; i < 5; i++) { await next(1); await next(2); }
  if (await go.count()) {
    const direction = host.getByRole("combobox", { name: "Pin direction" });
    await direction.selectOption("output");
    assert.deepEqual((await capture()).map(row => row[0]), ["Y"]);
    assert.equal(await controls(), undefined, "one output has no remote pager");
    await direction.selectOption("input");
    await host.locator("[data-list-filter]").fill("P100");
    assert.deepEqual(await rows.locator("th code").allTextContents(), ["P100"]);
    assert.match(await rows.innerText(), /Bit mapping \(2 \/ 2\)/);
    await host.locator("[data-list-filter]").fill("");
    await direction.selectOption("");
    assert.equal((await controls()).pages, 3);
    for (const step of [1, -1]) {
      for (let i = step === 1 ? 1 : 206; i > 0 && i <= 206;) {
        await go.fill(String(i));
        await go.press("Enter");
        const visible = await capture();
        const indexes = visible.map(([pin]) => pin === "Y" ? 206 : Number(pin.slice(1)) + 1);
        assert.ok(indexes.includes(i));
        i = (step === 1 ? Math.max(...indexes) : Math.min(...indexes)) + step;
      }
    }
  }
  const order = Array.from({ length: 206 }, (_, i) => i === 205 ? "Y" : "P" + i);
  assert.deepEqual([...pins.keys()].sort(), [...order].sort());
  await writeFile(dir + "/pins.json", JSON.stringify(order.map(pin => [pin, ...pins.get(pin)])));
  const inputs = page.locator("#fileInput");
  const load = async (files, name) => {
    await inputs.setInputFiles(files);
    await page.waitForFunction(name => document.querySelector("#statusBar").textContent.includes("Loaded " + name), name);
    if (!await page.locator("#navigatorPanel").isVisible()) await page.locator("#toggleNavigatorButton").click();
    await page.locator('[data-aig-nav-tab="objects"]').click();
    await page.locator("#domainNavigator [data-aig-select]").first().waitFor();
  };
  await page.setViewportSize({ width: 1600, height: 900 });
  const fixtures = "tests/fixtures/aig/";
  await load(fixtures + "shared_cone.dot", "shared_cone.dot");
  await shot("dot");
  await load([fixtures + "ci_metadata.blif", fixtures + "ci_metadata.csv"], "ci_metadata.blif");
  await page.locator("#domainNavigator [data-aig-select]").filter({ has: page.getByText("n10", { exact: true }) }).click();
  await page.locator('[data-aig-inspector-tab="analysis"]').click();
  await page.locator('[data-aig-nav-tab="names"]').click();
  await shot("blif");
  const metrics = { initial, mounted, selectMs, timings, viewport: compactViewport };
  await writeFile(dir + "/metrics.json", JSON.stringify(metrics));
  console.log(metrics);
}

await runInspectorCases({ viewport: compactViewport, run: trace });
