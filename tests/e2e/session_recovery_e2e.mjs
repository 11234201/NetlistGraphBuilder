import assert from "node:assert/strict";
import { importDesign, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

const savedKey = "netlistGraphBuilder.session.v2";
const source = name => `module ${name}(input a, output y); BUF u_${name}(.A(a), .Y(y)); endmodule`;
const node = (page, name) => page.locator(`#schematicMount [data-node-id="cell:u_${name}"]`);
async function openSaved(page, name) {
  await importDesign(page, name + ".v", source(name));
  await node(page, name).waitFor();
  await page.waitForFunction(({ key, moduleName }) => JSON.parse(sessionStorage.getItem(key))?.moduleName === moduleName,
    { key: savedKey, moduleName: name });
}

async function quota({ page }) {
  await openSaved(page, "small");
  const before = await page.evaluate(key => sessionStorage.getItem(key), savedKey);
  await importDesign(page, "large.v", "/*" + "x".repeat(6 * 1024 * 1024) + "*/\n" + source("large"));
  await node(page, "large").waitFor();
  const notice = page.locator("#sessionSaveNotice");
  await notice.waitFor();
  assert.match(await notice.innerText(), /large\.v.*lose the latest changes/);
  assert.equal(await page.evaluate(key => sessionStorage.getItem(key), savedKey), before);
  await notice.getByRole("button").click();
  const { visible: [details], entries } = await readFailureLog(page, "error", "Session could not be saved", 1);
  assert.equal(details.operation, "save-session");
  assert.equal(details.code, "session.save-failed");
  assert.equal(details.moduleName, "large");
  assert.equal(details.marked, true);
  assert.equal(details.error.name, "QuotaExceededError");
  assert.ok(details.documentId && details.documentRevision);
  assert.deepEqual(entries.filter(row => row.details?.code === "session.save-failed").map(row => row.details), [details]);
  assert.ok(await notice.isVisible());
  await page.reload();
  const recovery = page.locator("#sessionRecovery");
  await recovery.waitFor();
  assert.match(await recovery.innerText(), /large\.v[\s\S]*small\.v/);
  assert.equal(await page.locator("#schematicMount svg").count(), 0);
  await page.keyboard.press("Escape");
  await recovery.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(key => sessionStorage.getItem(key), savedKey), before);
  await page.reload();
  await recovery.getByRole("button", { name: "Restore older copy" }).click();
  await node(page, "small").waitFor();
  await page.reload();
  await node(page, "small").waitFor();
  assert.ok(await recovery.isHidden());
}

async function denied({ page }) {
  await openSaved(page, "old");
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    window.enableWrites = () => { Storage.prototype.setItem = original; };
    Storage.prototype.setItem = function(key, value) {
      if (this === sessionStorage) throw new DOMException("Storage disabled", "SecurityError");
      return original.call(this, key, value);
    };
  });
  await importDesign(page, "new.v", source("replacement"));
  await node(page, "replacement").waitFor();
  const notice = page.locator("#sessionSaveNotice");
  await notice.waitFor();
  assert.match(await notice.innerText(), /new\.v.*reopen an older design/);
  await page.locator("#fitButton").click();
  assert.ok(await notice.isVisible());
  // Another failed same-name import is a different document revision.
  await importDesign(page, "new.v", source("later"));
  await node(page, "later").waitFor();
  const { visible, entries } = await readFailureLog(page, "error", "Session could not be saved", 2);
  const failed = entries.filter(row => row.details?.code === "session.save-failed").map(row => row.details);
  assert.deepEqual(failed.map(row => row.moduleName), ["replacement", "later"]);
  assert.equal(failed[0].documentId, failed[1].documentId);
  assert.ok(failed[0].documentRevision < failed[1].documentRevision);
  for (const details of failed) {
    assert.equal(details.marked, false);
    assert.equal(details.error.name, "SecurityError");
    assert.deepEqual(visible.find(row => row.moduleName === details.moduleName), details);
  }
  await page.evaluate(() => window.enableWrites());
  await notice.getByRole("button").click();
  await notice.waitFor({ state: "hidden" });
  await page.reload();
  await node(page, "later").waitFor();
}

await runInspectorCases({ run: quota }, { run: denied });
console.log("Quota, explicit previous-copy recovery, disabled storage, retry and JSONL passed");
