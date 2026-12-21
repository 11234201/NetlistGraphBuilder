import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { changeSetting, importDesign, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

const settings = "netlistGraphBuilder.cellConfig.v1";
const readConfig = page => page.evaluate(key => JSON.parse(localStorage.getItem(key)), settings);
const profile = name => readFile(new URL("../fixtures/multibit/" + name + "_cell_config.json", import.meta.url));

async function checkConfirmationFailures(page, requestImport, requestReset, before) {
  await page.evaluate(() => {
    const show = HTMLDialogElement.prototype.showModal;
    HTMLDialogElement.prototype.showModal = function() {
      if (!this.matches(".cell-config-confirmation")) return show.call(this);
      throw new Error("Cell confirmation unavailable", { cause: new Error("Modal host blocked") });
    };
    window.restoreModal = () => { HTMLDialogElement.prototype.showModal = show; };
  });
  try {
    const failures = page.locator("#processLogList .level-error").filter({ hasText: "Cell confirmation unavailable" });
    await requestImport();
    await failures.first().waitFor();
    await requestReset();
    await failures.nth(1).waitFor();
  } finally {
    await page.evaluate(() => { window.restoreModal(); delete window.restoreModal; });
  }
  const { visible, entries } = await readFailureLog(page, "error", "Cell confirmation unavailable", 2);
  assert.deepEqual(visible.map(record => record.operation).sort(), ["cell-config.confirm-import", "cell-config.confirm-reset"]);
  assert.notEqual(visible[0].requestId, visible[1].requestId);
  for (const record of visible) {
    assert.equal(record.code, record.operation + ".failed");
    assert.ok(record.requestId);
    assert.equal(record.recovery, "kept-definitions");
    assert.equal(record.view, "single");
    assert.equal(record.error.cause.message, "Modal host blocked");
    assert.match(record.error.stack, /Cell confirmation unavailable/);
  }
  assert.equal(visible.find(record => record.operation === "cell-config.confirm-import").fileName, "conflict.json");
  const failures = entries.filter(item => item.level === "error");
  assert.ok(failures.every(item => item.phase === "render"));
  assert.deepEqual(failures.map(item => item.details), visible);
  assert.equal(await page.locator("dialog.cell-config-confirmation").count(), 0);
  assert.deepEqual(await readConfig(page), before);
}

async function checkConfig({ page, mount }) {
  const upload = (name, buffer) => page.locator("#cellConfigInput").setInputFiles({ name, mimeType: "application/json", buffer });
  const control = id => changeSetting(page.locator(id), () => page.locator(id).click());
  const status = page.locator("#statusBar");
  const mux = await profile("01_vector_mux"), selector = await profile("p8_selector");
  await upload("mux.json", mux);
  await status.filter({ hasText: "Imported Cell Config mux.json" }).waitFor();
  assert.match(await status.innerText(), /1 operator/);
  for (const id of ["#exportCellConfigButton", "#resetCellConfigButton"]) assert.ok(await page.locator(id).isEnabled());
  await upload("selector.json", selector);
  await status.filter({ hasText: "Imported Cell Config selector.json" }).waitFor();
  const before = await readConfig(page);
  assert.deepEqual(Object.keys(before.operatorProfiles.definitions).sort(), ["DEMO_PIN_SELECTOR", "DEMO_VECTOR_SELECTOR", "OP_MUX"]);
  const download = page.waitForEvent("download");
  await control("#exportCellConfigButton");
  assert.deepEqual(JSON.parse(await readFile(await (await download).path(), "utf8")), before);
  const changed = JSON.parse(mux);
  changed.operatorProfiles.definitions.OP_MUX.id = "replacement";
  const requestImport = () => upload("conflict.json", Buffer.from(JSON.stringify(changed)));
  const requestReset = () => control("#resetCellConfigButton");
  const dialog = page.locator("dialog.cell-config-confirmation");
  const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
  const confirm = dialog.locator(".dialog-button.primary");
  await requestImport();
  await dialog.waitFor();
  assert.match(await dialog.locator("li").innerText(), /OP_MUX/);
  assert.ok(await cancel.evaluate(button => button === document.activeElement));
  await cancel.click();
  await dialog.waitFor({ state: "detached" });
  assert.deepEqual(await readConfig(page), before);
  await requestReset();
  await dialog.waitFor();
  assert.ok(await cancel.evaluate(button => button === document.activeElement));
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await page.locator("#settingsMenu > summary:focus").waitFor();
  assert.deepEqual(await readConfig(page), before);
  await checkConfirmationFailures(page, requestImport, requestReset, before);
  await requestImport();
  await confirm.click();
  await status.filter({ hasText: "Imported Cell Config conflict.json" }).waitFor();
  const replaced = structuredClone(before);
  replaced.operatorProfiles.definitions.OP_MUX.id = "replacement";
  assert.deepEqual(await readConfig(page), replaced);
  await page.reload();
  await mount.locator("svg").waitFor();
  await importDesign(page, "profiles.v", "module Top(input [1:0] a,b,c,d,input s,input [3:0] sel,output [1:0] y,z);" +
    "OP_MUX x(.A(a),.B(b),.S(s),.Y(y)); DEMO_VECTOR_SELECTOR v(.D0(a),.D1(b),.D2(c),.D3(d),.SEL(sel),.Y(z)); endmodule");
  for (const [id, family] of [["x", "MUX"], ["v", "SELECTOR"]]) {
    await mount.locator(`[data-node-id="cell:${id}"][data-operator-family="${family}"][data-operator-status="verified"]`).waitFor();
  }
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key.endsWith("cellConfig.v1")) throw Object.assign(new Error("profile quota"), { code: "TEST_QUOTA" });
      return original.call(this, key, value);
    };
    window.restoreStorage = () => { Storage.prototype.setItem = original; };
  });
  await requestReset();
  await confirm.click();
  const { visible, entries } = await readFailureLog(page, "error", "profile quota", 1);
  assert.equal(visible[0].operation, "reset-cell-config");
  assert.match(visible[0].error.stack, /profile quota/);
  assert.deepEqual(entries.filter(item => item.details?.error?.code === "TEST_QUOTA").map(item => item.details), visible);
  assert.deepEqual(await readConfig(page), replaced);
  await page.evaluate(() => window.restoreStorage());
  await requestReset();
  await confirm.click();
  await page.locator("#statusBar").filter({ hasText: "definitions reset" }).waitFor();
  await page.reload();
  await mount.locator("svg").waitFor();
  assert.equal((await readConfig(page)).operatorProfiles, undefined);
  for (const id of ["#exportCellConfigButton", "#resetCellConfigButton"]) assert.ok(await page.locator(id).isDisabled());
}

async function checkFanout({ page, mount, panel }) {
  const loads = Array.from({ length: 8 }, (_, i) => "L l" + i + "(.A(n));").join(" ");
  const source = ["top", "peer"].map((name, side) =>
    "module " + name + "; wire n; D d(" + (side ? ".Q(n),.P(n)" : ".P(n),.Q(n)") + "); " + loads + " endmodule");
  await importDesign(page, "drivers.v", source.join(" ") + " module D(output P,output Q);endmodule module L(input A);endmodule");
  async function select(canvas, pin, restore) {
    await page.locator("#fitButton").click();
    const hub = canvas.locator('[data-node-id="hub:n:' + (pin === "P" ? 0 : 1) + '"]');
    await hub.locator(".node-shape").first().click();
    const driver = panel.locator('[data-selection-target-id="cell:d"]');
    await driver.waitFor();
    assert.equal(await driver.getAttribute("data-selection-target-terminal"), pin);
    if (restore) {
      const mode = page.locator("#netlistConnectionModeSelect");
      await changeSetting(mode, async () => {
        await mode.selectOption("bits");
        await page.locator("#statusBar").filter({ hasText: /^Ready/ }).waitFor();
      });
      await hub.and(canvas.locator(".is-selected")).waitFor();
      assert.equal(await driver.getAttribute("data-selection-target-terminal"), pin);
    }
    await driver.click();
    const marker = canvas.locator('[data-node-id="cell:d"] circle.is-selected');
    await marker.waitFor();
    assert.equal(await marker.getAttribute("data-pin-terminal"), pin);
    const wires = canvas.locator(".edge.is-selected");
    await wires.first().waitFor({ state: "attached" });
    const drivers = await wires.evaluateAll(paths => [...new Set(paths.map(path => path.dataset.edgeId))]);
    assert.equal(drivers.length, 1, JSON.stringify(drivers));
    return drivers[0];
  }
  async function checkCanvas(mountId, id) {
    const renderer = page.locator("#rendererSelect");
    await changeSetting(renderer, () => renderer.selectOption("canvas"));
    await page.waitForFunction(name => {
      const state = document.getElementById(name).__ngbViewportInspect?.();
      return state?.backend === "canvas" && !state.painting && state.selection?.edgeIds?.length;
    }, mountId);
    const selected = await page.locator("#" + mountId).evaluate(node => node.__ngbViewportInspect().selection);
    assert.deepEqual(selected.edgeIds, [id]);
    assert.deepEqual(selected.pinIds, ["Q"]);
    await changeSetting(renderer, () => renderer.selectOption("svg"));
    await page.locator("#" + mountId + ' circle[data-pin-terminal="Q"].is-selected').waitFor();
  }
  const p = await select(mount, "P"), q = await select(mount, "Q", true);
  assert.notEqual(p, q);
  await checkCanvas("schematicMount", q);
  await page.locator("#compareButton").click();
  await page.locator("#statusBar").filter({ hasText: "Compare ready" }).waitFor();
  for (const side of ["left", "right"]) {
    const canvas = page.locator("#" + side + "SchematicMount");
    const first = await select(canvas, "P"), second = await select(canvas, "Q");
    assert.notEqual(first, second);
    await checkCanvas(side + "SchematicMount", second);
  }
}

async function loadTiming(page, name, source) {
  await page.locator("#timingInput").setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(source) });
  await page.locator("#statusBar").filter({ hasText: "Loaded timing " + name }).waitFor();
}

async function checkSlack({ page, mount, inspector }, pin, slack) {
  const cell = mount.locator('[data-node-id="cell:b"]');
  await cell.locator(".timing-badge").filter({ hasText: slack }).waitFor();
  await cell.locator(".node-shape").first().click();
  await inspector.locator('[data-inspector-tab="timing"]').click();
  const row = inspector.locator(".timing-table tbody tr");
  assert.equal(await row.locator(".timing-pin-name").innerText(), pin);
  assert.ok((await row.innerText()).includes(slack));
  await page.locator("#fileMenu > summary").click();
  const download = page.waitForEvent("download");
  await page.locator("#exportSvgButton").click();
  const svg = await readFile(await (await download).path(), "utf8");
  assert.ok(svg.includes(slack));
  return svg;
}

async function checkDeclaredPins(context) {
  const { page } = context;
  const source = ["__default__", "other"].map(name =>
    "module " + name + "(input a,output z); child b(.A(a),.Z(z)); endmodule");
  await importDesign(page, "declared.v", source.join(" ") + " module child(input A,output Z);assign Z=A;endmodule");
  await page.locator("#statusBar").filter({ hasText: "Loaded declared.v" }).waitFor();
  await loadTiming(page, "pins.txt", "@module __default__\nb/A 2 1 -1\nb/GHOST 9 1 -8");
  const svg = await checkSlack(context, "A", "-1.000");
  assert.ok(!svg.includes("-8.000"));
  const { visible, entries } = await readFailureLog(page, "warning", "undeclared-module-pin", 1);
  assert.equal(visible[0].unmatchedExamples[0].point, "b/GHOST");
  assert.equal(visible[0].undeclaredModulePinCount, 1);
  assert.deepEqual(entries.filter(item => item.details?.code === "timing.partial-match").map(item => item.details), visible);
  await page.locator("#compareButton").click();
  await page.locator("#statusBar").filter({ hasText: "Compare ready" }).waitFor();
  await page.locator('#leftSchematicMount [data-node-id="cell:b"] .timing-badge').filter({ hasText: "-1.000" }).waitFor();
  await page.locator('#rightSchematicMount [data-node-id="cell:b"]').waitFor();
  assert.equal(await page.locator("#rightSchematicMount .timing-badge").count(), 0);
}

async function checkOccurrence(context) {
  const { page } = context;
  await importDesign(page, "roots.v", "module K(input a,output z); BUF b(.A(a),.Z(z)); endmodule " +
    "module \\T.X (input a,output z); K \\x::u (.a(a),.z(z)); endmodule " +
    "module \\T.X::x (input a,output z); K u(.a(a),.z(z)); endmodule");
  await page.locator("#statusBar").filter({ hasText: "Loaded roots.v" }).waitFor();
  await loadTiming(page, "roots.json", JSON.stringify({ unit: "ns",
    points: { "T.X/x::u/b/A": { slack: -1 }, "T.X::x/u/b/Z": { slack: -9 } } }));
  for (const [instance, pin, slack] of [["x::u", "A", "-1.000"], ["u", "Z", "-9.000"]]) {
    if (!await page.locator("#navigatorPanel").isVisible()) await page.locator("#toggleNavigatorButton").click();
    await page.locator('[data-nav-tab="hierarchy"]').click();
    if (!await page.locator("#moduleHierarchyFilter").isVisible()) await page.locator("#moduleHierarchySummary").click();
    await page.locator('[data-module-hierarchy-path="' + instance + '"]').click();
    await checkSlack(context, pin, slack);
  }
  await page.locator("#compareButton").click();
  await page.locator("#leftModuleSelect").selectOption("T.X");
  await page.locator("#rightModuleSelect").selectOption("T.X::x");
  await page.locator("#applyCompareButton").click();
  const left = page.locator("#leftSchematicMount"), right = page.locator("#rightSchematicMount");
  await left.locator('[data-node-id="cell:x::u"] .node-shape').first().dblclick();
  const first = left.locator('[data-node-id="cell:b"] .timing-badge');
  await first.filter({ hasText: "-1.000" }).waitFor();
  await right.locator('[data-node-id="cell:u"] .node-shape').first().dblclick();
  await right.locator('[data-node-id="cell:b"] .timing-badge').filter({ hasText: "-9.000" }).waitFor();
  assert.ok((await first.textContent()).includes("-1.000"));
}

await runInspectorCases({ run: checkConfig }, { run: checkFanout, viewport: { width: 1650, height: 1000 } },
  { run: checkDeclaredPins }, { run: checkOccurrence });
console.log("Verified operator config, multi-driver fanout, pin selection and scoped timing in the workbench.");
