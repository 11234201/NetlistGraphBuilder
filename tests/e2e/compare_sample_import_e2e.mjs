import assert from "node:assert/strict";
import { importDesign, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
const design = name => `module ${name}(input a,output y); BUF mine(.A(a),.Y(y)); endmodule`;
const view = (page, side) => page.locator('[data-compare-side="' + side + '"]');
const sample = { left: "compare_demo", right: "compare_demo_Flex" };

async function enter(page) {
  await page.locator("#compareButton").click();
  await view(page, "right").locator("svg").waitFor();
  assert.match(await page.locator("#compareLeftTimingStatus").textContent(), /shared/);
}

async function paste(page, side) {
  await page.locator("#compare" + side + "FilesMenu summary").click();
  await page.locator("#compare" + side + "PasteNetlistButton").click();
}

function replace(side, via) {
  return async ({ page, mount }) => {
    await enter(page);
    const peer = side === "left" ? "right" : "left";
    const name = via === "paste" ? "trial" : sample[peer];
    if (via === "paste") {
      await paste(page, side === "left" ? "Left" : "Right");
      await page.locator("#netlistTextInput").fill(design(name));
      await page.locator("#netlistTextDialog [data-text-submit]").click();
      await page.locator("#netlistTextDialog").waitFor({ state: "hidden" });
    } else {
      await page.locator(side === "left" ? "#compareLeftNetlistInput" : "#compareRightNetlistInput")
        .setInputFiles(file("user.v", design(name)));
    }
    await view(page, side).locator('[data-node-id="cell:mine"]').waitFor();
    assert.equal(await mount.isVisible(), false);
    assert.equal(await page.locator("#" + peer + "ModuleSelect").inputValue(),
      sample[peer] + (via === "file" ? " [built-in sample]" : ""));
    assert.equal(await page.locator("#" + side + "ModuleSelect").inputValue(),
      name + (via === "file" ? " [user.v]" : ""));
    assert.match(await view(page, peer).locator("header").textContent(), /built-in sample/);
    for (const control of ["Left", "Right"]) {
      assert.equal(await page.locator("#compare" + control + "TimingStatus").textContent(), "none");
    }
    assert.equal(await page.locator("#processLogList .level-error").count(), 0);
  };
}

async function preserve({ page, mount }) {
  await enter(page);
  const before = await page.locator("#compareMount svg").evaluateAll(nodes => nodes.map(node => node.outerHTML));
  await paste(page, "Right");
  await page.locator("#netlistTextInput").fill(design("trial"));
  await page.locator("#cancelNetlistTextButton").click();
  await page.locator("#compareRightNetlistInput").setInputFiles(file("broken.v", "invalid verilog"));
  const { visible: [failure], entries } = await readFailureLog(page, "error", "netlist.merge-parse-failed", 1);
  assert.equal(failure.compareSide, "right");
  assert.equal(failure.operation, "import.merge-netlist");
  assert.equal(failure.recovery, "retained-previous-view");
  assert.ok(failure.documentId && failure.error.stack);
  assert.deepEqual(entries.filter(row => row.level === "error").map(row => row.details), [failure]);
  assert.deepEqual(await page.locator("#compareMount svg").evaluateAll(nodes => nodes.map(node => node.outerHTML)), before);
  assert.match(await page.locator("#compareRightTimingStatus").textContent(), /shared/);
  await importDesign(page, "user.v", design("trial"));
  await mount.locator('[data-node-id="cell:mine"]').waitFor();
  assert.equal(await page.locator("#comparePanel").isVisible(), false);
  assert.equal(await page.locator("#rightModuleSelect option").count(), 1);
}

await runInspectorCases({ run: replace("right", "paste") }, { run: replace("left", "paste") },
  { run: replace("right", "file") }, { run: replace("left", "file") }, { run: preserve });
console.log("Compare sample imports passed for both sides, file and paste, collisions, timing, cancel, Log/JSONL and Open");
