import assert from "node:assert/strict";
import { importDesign, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

const source = instance => `module top(input a, output y); BUF ${instance}(.A(a), .Y(y)); endmodule`;
const file = id => ({ name: id + ".v", mimeType: "text/plain", buffer: Buffer.from(source(id)) });

async function compare({ page, mount }) {
  await importDesign(page, "start.v", source("first"));
  const button = page.locator("#compareButton");
  const first = mount.locator('[data-node-id="cell:first"]');
  await first.waitFor();
  const camera = () => mount.locator(".schematic-content").getAttribute("transform");
  const initial = await camera();
  await first.hover();
  await page.mouse.wheel(0, -150);
  await page.waitForFunction(before => document.querySelector("#schematicMount .schematic-content")
    .getAttribute("transform") !== before, initial);
  const before = await camera();
  await button.click();
  await page.locator("#statusBar").filter({ hasText: "File → Add design file(s)" }).waitFor();
  assert.equal(await camera(), before);
  assert.equal(await first.isVisible(), true);
  await page.locator("#addDesignInput").setInputFiles([file("second"), file("third")]);
  await page.waitForFunction(() => document.querySelector("#rightModuleSelect").options.length === 3);
  const added = await camera();
  const initialRight = await page.locator("#rightModuleSelect").inputValue();
  await button.click();
  const dialog = page.getByRole("dialog", { name: "Choose module B" });
  await dialog.waitFor();
  const select = dialog.locator("select");
  assert.equal(await select.inputValue(), "");
  assert.deepEqual(await select.locator("option:not([disabled])").allTextContents(), ["top [second.v]", "top [third.v]"]);
  // The native close event is queued. A newer request can arrive in the gap.
  await select.selectOption("top [second.v]");
  await dialog.evaluate(element => {
    element.dataset.oldPicker = "true";
    element.close("apply");
    document.getElementById("compareButton").click();
  });
  await page.locator("dialog[data-old-picker]").waitFor({ state: "detached" });
  await dialog.waitFor();
  assert.equal(await select.inputValue(), "");
  assert.equal(await page.locator("#rightModuleSelect").inputValue(), initialRight);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  assert.equal(await camera(), added);
  assert.equal(await first.isVisible(), true);
  await page.evaluate(() => {
    const show = HTMLDialogElement.prototype.showModal;
    HTMLDialogElement.prototype.showModal = function () {
      HTMLDialogElement.prototype.showModal = show;
      throw new Error("Picker unavailable", { cause: new Error("native dialog failure") });
    };
  });
  await button.click();
  const { visible: [failure], entries } = await readFailureLog(page, "error", "compare.choose-peer.failed", 1);
  assert.equal(failure.operation, "compare.choose-peer");
  assert.equal(failure.error.cause.message, "native dialog failure");
  assert.ok(failure.documentId && failure.error.stack);
  assert.deepEqual(entries.filter(row => row.level === "error").map(row => row.details), [failure]);
  assert.equal(await first.isVisible(), true);
  await button.click();
  await select.selectOption("top [third.v]");
  await dialog.getByRole("button", { name: "Compare" }).click();
  await page.locator('#leftSchematicMount [data-node-id="cell:first"]').waitFor();
  await page.locator('#rightSchematicMount [data-node-id="cell:third"]').waitFor();
}

await runInspectorCases({ run: compare });
console.log("Compare guidance, ambiguous version choice, cancel, camera retention and failure Log/JSONL passed");
