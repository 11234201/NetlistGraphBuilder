import assert from "node:assert/strict";
import { runInspectorCases } from "./inspector_test_helpers.mjs";

async function modal({ page, mount }) {
  const text = "module clipboard(input a,output b); BUF replaced(.A(a),.Y(b)); endmodule";
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(page.url()).origin });
  await page.evaluate(value => navigator.clipboard.writeText(value), text);
  await page.locator("#helpButton").click();
  await page.locator("#closeHelpButton").focus();
  const old = await mount.locator("svg").elementHandle();
  await page.evaluate(() => window.addEventListener("paste", event => {
    document.body.dataset.globalPaste = String(event.defaultPrevented);
  }, {once:true}));
  await page.keyboard.press("Control+v");
  await page.waitForFunction(() => document.body.hasAttribute("data-global-paste"));
  assert.equal(await page.locator("body").getAttribute("data-global-paste"), "false");
  await page.locator("#helpDialog[open]").waitFor();
  assert.ok(await old.evaluate(node => node.isConnected));
  await page.keyboard.press("Escape");
  await page.locator("#helpDialog").waitFor({state:"hidden"});
  for (const id of ["sessionRecovery", "cellDefinitionDialog", "pathReportDialog", "netlistTextDialog"]) {
    const blocked = await page.evaluate(({id, text}) => {
      const dialog = document.getElementById(id);
      dialog.showModal();
      const transfer = new DataTransfer();
      transfer.items.add(new File([text], "dropped.v"));
      const files = dialog.dispatchEvent(new ClipboardEvent("paste",
        {bubbles:true, cancelable:true, clipboardData:transfer}));
      const drop = dialog.dispatchEvent(new DragEvent("drop",
        {bubbles:true, cancelable:true, dataTransfer:transfer}));
      const overlay = document.body.classList.contains("is-dragging-files");
      dialog.close();
      return {files, drop, overlay};
    }, {id, text});
    assert.deepEqual(blocked, {files:true, drop:false, overlay:false}, id);
    assert.ok(await old.evaluate(node => node.isConnected));
  }
  await page.locator("#searchInput").focus();
  await page.keyboard.press("Control+v");
  assert.equal(await page.locator("#searchInput").inputValue(), text);
  assert.ok(await old.evaluate(node => node.isConnected));
  await page.locator("#toggleNavigatorButton").focus();
  await page.keyboard.press("Control+v");
  await mount.locator('[data-node-id="cell:replaced"]').waitFor();
}

async function menuSearch({ page, mount }) {
  await page.setViewportSize({width:800, height:600});
  await page.locator("#fileMenu > summary").press("Enter");
  for (let i = 0; i < 60 && !(await page.locator("#searchInput:focus").count()); i++) {
    await page.keyboard.press("Tab");
  }
  await page.locator("#searchInput:focus").fill("u_j");
  assert.equal(await page.locator(".toolbar-menu[open]").count(), 0);
  const first = page.locator('#searchResults [data-search-index="0"]');
  await first.waitFor();
  assert.deepEqual(await first.evaluate(button => {
    const {left, top, width, height} = button.getBoundingClientRect();
    return [0.1, 0.5, 0.9].map(f => button.contains(document.elementFromPoint(left + f * width, top + height / 2)));
  }), [true,true,true]);
  await page.keyboard.press("Escape");
  await page.locator("#fileMenu > summary").press("Enter");
  await page.keyboard.press("Shift+Tab");
  assert.equal(await page.locator("#fileMenu[open]").count(), 0);
  await page.setViewportSize(viewport);
  for (const id of ["fileMenu", "settingsMenu"]) {
    const summary = page.locator("#" + id + " > summary");
    await summary.press("Enter");
    await page.locator("#" + id + "[open]").waitFor();
    await page.keyboard.press("/");
    const search = page.locator("#searchInput:focus");
    await search.fill("u_join");
    const row = page.locator('#searchResults [data-search-index="0"]');
    await row.waitFor();
    assert.deepEqual(await row.evaluate(button => {
      const {left, top, width, height} = button.getBoundingClientRect();
      return [0.1, 0.5, 0.9].map(f => button.contains(document.elementFromPoint(left + f * width, top + height / 2)));
    }), [true, true, true], id);
    assert.equal(await page.locator(".toolbar-menu[open]").count(), 0);
    if (id === "fileMenu") await row.click();
    else await search.press("Enter");
    await mount.locator('[data-node-id="cell:u_join"].is-selected').waitFor();
    await page.locator("#searchResults").waitFor({state:"hidden"});
  }
  await page.locator("#compareButton").click();
  await page.locator("#compareMount").waitFor();
  for (const id of ["compareLeftFilesMenu", "compareRightFilesMenu", "compareOptionsMenu"]) {
    await page.locator("#" + id + " > summary").press("Enter");
    await page.locator("#" + id + "[open]").waitFor();
    await page.keyboard.press("/");
    await page.locator("#searchInput:focus").waitFor();
    assert.equal(await page.locator(".toolbar-menu[open]").count(), 0);
    await page.keyboard.press("Escape");
  }
  await page.locator("#fileMenu > summary").press("Enter");
  await page.locator("#openRightPathForSvg").press("Enter");
  await page.locator("#pathFind:focus").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("#fileMenu > summary:focus").waitFor();
}

const viewport = { width: 1024, height: 640 };
await runInspectorCases({run:menuSearch, viewport}, {run:modal, viewport});
console.log("Menu hit testing, keyboard search and modal clipboard isolation passed");
