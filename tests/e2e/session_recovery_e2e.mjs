import assert from "node:assert/strict";
import { importDesign, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

const savedKey = "netlistGraphBuilder.session.v2";
const viewKey = "netlistGraphBuilder.session.view.v2";
const source = name => `module ${name}(input a, output y); BUF u_${name}(.A(a), .Y(y)); endmodule`;
const node = (page, name) => page.locator(`#schematicMount [data-node-id="cell:u_${name}"]`);
async function openSaved(page, name) {
  await importDesign(page, name + ".v", source(name));
  await node(page, name).waitFor();
  await page.waitForFunction(({ key, moduleName }) => JSON.parse(sessionStorage.getItem(key))?.moduleName === moduleName,
    { key: savedKey, moduleName: name });
}

async function damageOnNextReload(page, changes) {
  await page.addInitScript(({ key, changes }) => {
    if (sessionStorage.damagedOnce) return;
    const snapshot = JSON.parse(sessionStorage.getItem(key));
    sessionStorage.setItem(key, JSON.stringify({ ...snapshot, ...changes }));
    sessionStorage.damagedOnce = "yes";
  }, { key: savedKey, changes });
  await page.reload();
}

async function recoverPasted({ page, mount }) {
  const text = source("alpha") + "\n" + source("beta");
  await page.locator("#fileMenu > summary").click();
  await page.locator("#pasteNetlistButton").click();
  await page.locator("#netlistTextInput").fill(text);
  await page.locator("[data-text-submit]").click();
  await node(page, "alpha").locator(".node-shape").click();
  await page.waitForFunction(key => JSON.parse(sessionStorage.getItem(key))?.selectedObjectRef?.localId === "u_alpha", savedKey);
  await damageOnNextReload(page, { moduleName: "gone" });
  const chooser = page.getByRole("dialog", { name: "Open a module from the saved source" });
  await chooser.waitFor();
  await page.keyboard.press("Escape");
  await chooser.waitFor({ state: "hidden" });
  const retained = await page.evaluate(key => sessionStorage.getItem(key), savedKey);
  assert.equal(JSON.parse(retained).source, text);
  assert.equal(await mount.locator("svg").count(), 0);
  await page.reload();
  await chooser.waitFor();
  assert.equal(await page.evaluate(key => sessionStorage.getItem(key), savedKey), retained);
  await chooser.getByRole("combobox").selectOption("beta");
  await chooser.getByRole("button", { name: "Open module" }).click();
  await node(page, "beta").waitFor();
  assert.equal(await mount.locator(".is-selected").count(), 0);
  const { visible: [failure], entries } = await readFailureLog(page, "error", "Stored design could not be restored", 1);
  assert.equal(failure.operation, "session.restore");
  assert.equal(failure.error.code, "session.module-unavailable");
  assert.equal(failure.recovery, "retained-saved-session");
  assert.equal(failure.moduleName, "gone");
  assert.ok(failure.error.stack);
  assert.deepEqual(entries.filter(row => row.details?.code === failure.code).map(row => row.details), [failure]);
  await page.reload();
  await node(page, "beta").waitFor();
  assert.equal(await mount.locator(".is-selected").count(), 0);
  assert.equal(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)).source, savedKey), text);
}

async function damagedSource({ page, mount }) {
  await openSaved(page, "old");
  await damageOnNextReload(page, { source: "invalid" });
  for (let i = 0; i < 2; ++i) {
    await page.locator("#statusBar").filter({ hasText: /Saved source retained/ }).waitFor();
    assert.equal(await mount.locator("svg").count(), 0);
    assert.equal(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)).source, savedKey), "invalid");
    if (!i) await page.reload();
  }
  await openSaved(page, "replacement");
  await page.reload();
  await node(page, "replacement").waitFor();
}

async function unreadable({ page, mount }) {
  await openSaved(page, "older");
  await damageOnNextReload(page, { version: 99 });
  const warning = page.getByRole("dialog", { name: "The saved session could not be read" });
  await warning.getByRole("button", { name: "Start empty" }).click();
  await page.reload();
  await warning.waitFor();
  assert.equal(await mount.locator("svg").count(), 0);
  assert.equal(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)).version, savedKey), 99);
}

async function sharedSource({ page, mount }) {
  const text = "/*" + "x".repeat(1024 * 1024) + "*/\n" + source("cached");
  await importDesign(page, "cached.v", text);
  await page.waitForFunction(key => !!JSON.parse(sessionStorage.getItem(key))?.sessionBaseId, savedKey);
  const cell = node(page, "cached").locator(".node-shape");
  const port = mount.locator('[data-node-id="input:a"] .node-shape');
  await page.evaluate(({ savedKey, viewKey }) => {
    const original = Storage.prototype.setItem;
    window.saves = [];
    Storage.prototype.setItem = function(key, value) {
      if (this === sessionStorage && (key === savedKey || key === viewKey)) window.saves.push([key, value.length]);
      return original.call(this, key, value);
    };
  }, { savedKey, viewKey });
  for (const [target, id] of [[cell, "u_cached"], [port, "a"], [cell, "u_cached"]]) {
    await target.click();
    await page.waitForFunction(({ viewKey, id }) => JSON.parse(sessionStorage.getItem(viewKey))?.selectedObjectRef?.localId === id,
      { viewKey, id });
  }
  const saves = await page.evaluate(() => window.saves);
  assert.ok(saves.length >= 3 && saves.every(([key, bytes]) => key === viewKey && bytes < 4096));
  // The last gesture may still be waiting for the debounce at beforeunload.
  await port.click();
  await page.reload();
  await mount.locator('[data-node-id="input:a"].is-selected').waitFor();
  assert.equal(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)).source, savedKey), text);
  await page.addInitScript(key => sessionStorage.setItem(key, "{"), viewKey);
  await page.reload();
  await cell.waitFor();
  const { visible: [warning], entries } = await readFailureLog(page, "warning", "Saved view was damaged", 1);
  assert.equal(warning.operation, "load-session");
  assert.equal(warning.code, "session.view-invalid");
  assert.equal(warning.moduleName, "cached");
  assert.equal(warning.error.name, "SyntaxError");
  assert.ok(warning.error.stack);
  assert.deepEqual(entries.filter(row => row.details?.code === warning.code).map(row => row.details), [warning]);
}

async function quota({ page }) {
  await openSaved(page, "small");
  const before = await page.evaluate(key => sessionStorage.getItem(key), savedKey);
  await page.evaluate(savedKey => {
    const original = Storage.prototype.setItem;
    window.largeWrites = 0;
    Storage.prototype.setItem = function(key, value) {
      if (this === sessionStorage && key === savedKey && value.length > 5000000) window.largeWrites++;
      return original.call(this, key, value);
    };
  }, savedKey);
  await importDesign(page, "large.v", "/*" + "x".repeat(6 * 1024 * 1024) + "*/\n" + source("large"));
  await node(page, "large").waitFor();
  const notice = page.locator("#sessionSaveNotice");
  await notice.waitFor();
  assert.match(await notice.innerText(), /large\.v.*lose the latest changes/);
  assert.equal(await page.evaluate(key => sessionStorage.getItem(key), savedKey), before);
  await node(page, "large").locator(".node-shape").click();
  await page.waitForTimeout(300); // beyond the autosave debounce
  assert.equal(await page.evaluate(() => window.largeWrites), 1);
  await notice.getByRole("button").click();
  await page.waitForFunction(() => window.largeWrites === 2);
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

async function firstFailure({ page }) {
  // Use an isolated tab with no prior copy. The first attempted write leaves
  // only the small marker, including when beforeunload retries the save.
  await page.evaluate(key => {
    sessionStorage.removeItem(key);
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function(name, value) {
      if (this === sessionStorage && name === key) throw new DOMException("Quota reached", "QuotaExceededError");
      return original.call(this, name, value);
    };
  }, savedKey);
  await importDesign(page, "first.v", source("first"));
  await node(page, "first").waitFor();
  await page.locator("#sessionSaveNotice").filter({ hasText: "first.v" }).waitFor();
  await page.reload();
  const recovery = page.locator("#sessionRecovery");
  await recovery.waitFor();
  assert.match(await recovery.innerText(), /first\.v[\s\S]*original file/);
  assert.ok(await recovery.locator('[value="previous"]').isHidden());
  assert.equal(await page.locator("#schematicMount svg").count(), 0);
  await recovery.getByRole("button", { name: "Start empty" }).click();
  const { visible: [warning], entries } = await readFailureLog(page, "warning", "No saved copy", 1);
  assert.equal(warning.code, "session.no-saved-copy");
  assert.equal(warning.fileName, "first.v");
  assert.deepEqual(entries.filter(row => row.details?.code === warning.code).map(row => row.details), [warning]);
  await openSaved(page, "first");
  await page.reload();
  await node(page, "first").waitFor();
  assert.ok(await recovery.isHidden());
}

async function sampleTiming({ page, mount }) {
  await mount.locator("text").filter({ hasText: /0\.040/ }).first().waitFor();
  const buffer = Buffer.from(JSON.stringify({ module: "compare_demo", points: { "u_join/ZN": { slack: -8.12 } } }));
  await page.locator("#timingInput").setInputFiles({ name: "real.json", mimeType: "application/json", buffer });
  await mount.locator("text").filter({ hasText: /8\.120/ }).first().waitFor();
  await page.reload();
  await mount.locator("svg").waitFor();
  assert.doesNotMatch(await mount.textContent(), /0\.040|8\.120/);
  assert.match(await page.locator("#statusBar").textContent(), /Reload.*Timing/);
  const { visible: [warning], entries } = await readFailureLog(page, "warning", "Reload your Timing", 1);
  assert.equal(warning.code, "session.timing-reload-required");
  assert.equal(warning.operation, "session.restore");
  assert.ok(warning.documentId && warning.documentRevision);
  assert.deepEqual(entries.filter(row => row.details?.code === warning.code).map(row => row.details), [warning]);
  await page.reload();
  await mount.locator("svg").waitFor();
  assert.doesNotMatch(await mount.textContent(), /0\.040/);
}

await runInspectorCases({ run: sharedSource }, { run: recoverPasted }, { run: damagedSource }, { run: unreadable },
  { run: quota }, { run: denied }, { run: firstFailure }, { run: sampleTiming });
console.log("Verified large view saves, source recovery, quota, previous copy, disabled storage, retry, Timing and JSONL");
