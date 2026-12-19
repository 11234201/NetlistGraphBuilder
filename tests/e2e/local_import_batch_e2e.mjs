import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInspectorCases } from "./inspector_test_helpers.mjs";

const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
const source = id => `module ${id}(input a, output y); BUF u_${id}(.A(a),.Y(y)); endmodule`;
const valid = id => file(id + ".v", source(id));
const bad = name => file(name, "invalid source not to export");
const status = (page, text) => page.locator("#statusBar").filter({ hasText: text }).waitFor();

async function lateHeader({ page, mount }) {
  const header = "`timescale 1ns/1ps\n" + "// generated metadata\n".repeat(4000);
  const text = header + source("delayed");
  await page.evaluate(text => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([text], "design.txt"));
    window.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, cancelable: true }));
  }, text);
  await mount.locator('[data-node-id="cell:u_delayed"]').waitFor();
  await page.locator("#fileInput").setInputFiles([file("design.txt", text), valid("peer")]);
  await status(page, /Imported 2\/2.*design.txt.*peer.v.*2 module/);
  assert.equal(await page.locator("#statusBar button").count(), 0);
}

async function partial({ page, mount }) {
  const input = page.locator("#fileInput");
  const action = page.getByRole("button", { name: "Show errors" });
  for (const [files, cell, failed] of [
    [[bad("early.v"), valid("first")], "first", "early.v"],
    [[valid("second"), bad("late.v")], "second", "late.v"],
    [[bad("unknown.txt"), valid("third")], "third", "unknown.txt"]
  ]) {
    // A previous filter must not hide the current batch's diagnostic.
    await page.locator("#processLogLevelFilter").evaluate(select => {
      select.value = "warning";
      select.dispatchEvent(new Event("change"));
    });
    await input.setInputFiles(files);
    await status(page, `Imported 1/2 · 1 failed · Show errors · ${failed}`);
    await mount.locator(`[data-node-id="cell:u_${cell}"]`).waitFor();
    await action.click();
    assert.equal(await page.locator("#processLogLevelFilter").inputValue(), "error");
    const details = page.locator("#processLogList li.level-error details[open]").filter({ hasText: failed });
    const diagnostic = JSON.parse(await details.locator("pre").innerText());
    assert.equal(diagnostic.fileName, failed);
    assert.ok(diagnostic.error.stack);
    assert.equal(await details.locator("summary").evaluate(item => document.activeElement === item), true);
    await page.locator("#closeProcessLogButton").click();
  }
  await input.setInputFiles([bad("broken.v"), file("wrong.rpt", "point at rt slack\nu_third/Y 2 1 -1")]);
  await status(page, "Imported 0/2 · 1 failed · 1 skipped");
  await mount.locator('[data-node-id="cell:u_third"]').waitFor();
  assert.equal(await mount.locator(".timing-badge").count(), 0);
  await action.click();
  const download = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const jsonl = await readFile(await (await download).path(), "utf8");
  assert.doesNotMatch(jsonl, /invalid source not to export|wrong\.rpt/);
  const errors = jsonl.trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(errors.map(e => e.details.code), ["netlist.parse-failed", "netlist.merge-parse-failed",
    "classify-file.failed", "netlist.parse-failed"]);
  for (const entry of errors) {
    const row = page.locator(`#processLogList li[data-log-sequence="${entry.sequence}"] pre`);
    assert.deepEqual(JSON.parse(await row.textContent()), entry.details);
  }
}

async function interrupt({ page, mount }) {
  await page.evaluate(() => {
    const read = File.prototype.text;
    File.prototype.text = async function () {
      if (this.name === "hold.v") {
        await new Promise(resolve => { window.releaseFile = resolve; });
        delete window.releaseFile;
        throw new Error("obsolete read failure");
      }
      return read.call(this);
    };
  });
  for (const mode of ["cancel", "replace"]) {
    const input = page.locator("#fileInput");
    await input.setInputFiles([valid(mode), valid("hold"), valid("never")]);
    await page.waitForFunction(() => window.releaseFile);
    await mount.locator(`[data-node-id="cell:u_${mode}"]`).waitFor();
    if (mode === "cancel") await page.getByRole("button", { name: "Cancel Opening files" }).click();
    else {
      await input.setInputFiles(valid("current"));
      await mount.locator('[data-node-id="cell:u_current"]').waitFor();
      await status(page, "Loaded current.v");
    }
    await page.evaluate(() => new Promise(resolve => {
      window.releaseFile();
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }));
    if (mode === "cancel") await status(page, "Imported 1/3 · 2 cancelled");
    else assert.match(await page.locator("#statusBar").textContent(), /^Loaded current\.v/);
  }
  await page.locator("#toggleProcessLogButton").click();
  assert.equal(await page.locator("#processLogList li.level-error").count(), 0);
}

await runInspectorCases({ run: lateHeader }, { run: partial }, { run: interrupt });
console.log("Local imports preserved long headers, batch outcomes, scoped diagnostics and cancellation");
