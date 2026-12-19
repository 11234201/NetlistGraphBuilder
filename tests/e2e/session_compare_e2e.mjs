import assert from "node:assert/strict";
import { importDesign, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

const source = ["top", "ref", "rev_a", "rev_b"].map(name =>
  `module ${name}(input a,output y); BUF u_${name}(.A(a),.Y(y)); endmodule`).join("\n");
const key = "netlistGraphBuilder.session.v2";
const cell = (page, side, name) => page.locator(`#${side}SchematicMount [data-node-id="cell:u_${name}"]`);

async function resumePair({ page, mount }) {
  await importDesign(page, "revisions.v", source);
  const single = mount.locator('[data-node-id="cell:u_top"]');
  await single.waitFor();
  const openPair = async () => {
    await page.locator("#compareButton").click();
    await cell(page, "left", "top").waitFor();
    await cell(page, "right", "ref").waitFor();
    await page.locator("#leftModuleSelect").selectOption("rev_a");
    await page.locator("#rightModuleSelect").selectOption("rev_b");
    await page.locator("#applyCompareButton").click();
    await cell(page, "left", "rev_a").waitFor();
    await cell(page, "right", "rev_b").waitFor();
  };
  await openPair();
  await page.reload();
  await single.waitFor();
  await openPair();
  const selectB = async () => {
    const target = cell(page, "right", "rev_b");
    await target.locator(".node-shape").click();
    await page.locator("#setFocusedRootButton").click();
    await page.locator('#rightSchematicMount .focused-root[data-node-id="cell:u_rev_b"]').waitFor();
    const content = page.locator("#rightSchematicMount .schematic-content");
    await target.hover();
    const before = await content.getAttribute("transform");
    await page.mouse.wheel(0, 180);
    await page.waitForFunction(value => document.querySelector("#rightSchematicMount .schematic-content")
      ?.getAttribute("transform") !== value, before);
    return content.getAttribute("transform");
  };
  const zoomed = await selectB();
  console.log("Standard re-entry: Compare, select A, select B, Apply, select B object, Replace roots, zoom");
  // A non-applied choice is intentionally different from both visible panes.
  await page.locator("#rightModuleSelect").selectOption("ref");
  await page.reload();
  await single.waitFor();
  assert.ok(await page.locator("#comparePanel").isHidden());
  const file = page.locator("#fileMenu > summary");
  const resume = page.locator("#resumeCompareButton");
  await file.click();
  await resume.waitFor();
  assert.match(await resume.innerText(), /rev_a.*rev_b/s);
  await resume.click();
  await cell(page, "left", "rev_a").waitFor();
  await cell(page, "right", "rev_b").waitFor();
  assert.equal(await page.locator("#rightModuleSelect").inputValue(), "rev_b");
  assert.equal(await page.locator("#compareMount .node.is-selected").count(), 0);
  assert.equal(await page.locator("#compareMount .focused-root").count(), 0);
  assert.notEqual(await page.locator("#rightSchematicMount .schematic-content").getAttribute("transform"), zoomed);
  await selectB();
  console.log("Resume: File, resume pair, select B object, Replace roots, zoom");
  await page.addInitScript(key => {
    const snapshot = JSON.parse(sessionStorage.getItem(key));
    snapshot.comparePair.right.moduleName = "missing";
    sessionStorage.setItem(key, JSON.stringify(snapshot));
  }, key);
  await page.reload();
  await single.waitFor();
  await file.click();
  assert.ok(await resume.isHidden());
  await page.keyboard.press("Escape");
  const { visible: [warning], entries } = await readFailureLog(page, "warning", "Saved Compare pair", 1);
  assert.equal(warning.code, "session.compare-pair-unavailable");
  assert.equal(warning.operation, "session.restore");
  assert.equal(warning.recovery, "retained-single");
  assert.ok(warning.documentId && warning.documentRevision && warning.error.stack);
  assert.deepEqual(entries.filter(row => row.details?.code === warning.code).map(row => row.details), [warning]);
  assert.ok(await single.isVisible());
}

async function resumeOccurrence({ page, mount }) {
  await importDesign(page, "nested.v", `
    module top(input a, output y); child u1(.a(a), .y(y)); child u2(.a(a), .y()); endmodule
    module ref(input a, output y); BUF u_ref(.A(a), .Y(y)); endmodule
    module child(input a, output y); BUF u_child(.A(a), .Y(y)); endmodule`);
  const single = mount.locator('[data-node-id="cell:u1"]');
  await single.waitFor();
  await page.locator("#compareButton").click();
  await cell(page, "right", "ref").waitFor();
  const pin = page.locator('#leftSchematicMount [data-node-id="cell:u2"] circle[data-pin-name="a"]');
  await pin.dblclick();
  await cell(page, "left", "child").waitFor();
  await page.reload();
  await single.waitFor();
  await page.locator("#fileMenu > summary").click();
  const resume = page.locator("#resumeCompareButton");
  await resume.waitFor();
  assert.match(await resume.innerText(), /top \/ u2.*ref/s);
  await resume.click();
  await cell(page, "left", "child").waitFor();
  await cell(page, "right", "ref").waitFor();
  await page.locator('#leftSchematicMount [data-port-name="a"] .node-shape').dblclick();
  await pin.waitFor();
  assert.match(await pin.getAttribute("class"), /is-selected/);
  assert.equal(await page.getByRole("dialog", { name: "Choose a parent occurrence" }).count(), 0);
}

async function resumeWithoutTiming({ page, mount }) {
  await page.locator("#compareButton").click();
  const left = page.locator("#leftSchematicMount");
  const slack = pattern => left.locator("text").filter({ hasText: pattern }).first();
  await slack(/0\.040/).waitFor();
  const buffer = Buffer.from(JSON.stringify({ module: "compare_demo", points: { "u_join/ZN": { slack: -8.12 } } }));
  await page.locator("#compareLeftTimingInput").setInputFiles({ name: "lab.json", mimeType: "application/json", buffer });
  await slack(/8\.120/).waitFor();
  await page.reload();
  await mount.locator("svg").waitFor();
  assert.doesNotMatch(await mount.textContent(), /0\.040|8\.120/);
  assert.match(await page.locator("#statusBar").textContent(), /Reload.*Timing/);
  await page.locator("#fileMenu > summary").click();
  await page.locator("#resumeCompareButton").click();
  await left.locator("svg").waitFor();
  for (const side of ["Left", "Right"]) {
    assert.equal(await page.locator("#compare" + side + "TimingStatus").textContent(), "none");
  }
  assert.doesNotMatch(await left.textContent(), /0\.040|8\.120/);
}

await runInspectorCases({ run: resumePair }, { run: resumeOccurrence }, { run: resumeWithoutTiming });
