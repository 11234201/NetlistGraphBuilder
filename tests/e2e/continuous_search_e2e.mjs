import assert from "node:assert/strict";
import { importDesign, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

const viewport = { width: 1600, height: 900 };
const here = i => "probe_" + String(i).padStart(3, "0");
const inputs = Array.from({ length: 121 }, (_, i) => here(i));
const source = "module bank(input a,output y); wire " + inputs.slice(0, 44).map((_, i) => "n" + i).join(",") + ";\n" +
  inputs.slice(0, 45).map((name, i) => "BUF " + name + "(.A(" + (i ? "n" + (i - 1) : "a") +
    "),.Y(" + (i === 44 ? "y" : "n" + i) + "));").join("\n") +
  "\nendmodule\nmodule other(input x,output z); BUF p(.A(x),.Y(z)); endmodule";
const file = (name, body) => ({ name, mimeType: "text/plain", buffer: Buffer.from(body) });

async function delayAndFail(page) {
  await page.route("**/src/app/show_path_worker.js", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace('case "find":', '$&\n' + [
      '      if (query.term === "probe_" && query.page === 1 && globalThis.failNext) {',
      '        throw new Error("Injected endpoint continuation", { cause: new Error("Lookup unavailable") });',
      '      }',
      '      if (query.term === "probe_" && query.page === 0) globalThis.failNext = true;',
      '      if (query.term === "probe_002") globalThis.failLabel = true;'
    ].join("\n")).replace('case "labels":', '$&\n' +
      '      if (globalThis.failLabel) throw new Error("Label lookup failed", { cause: new Error("Missing label") });\n');
    await route.fulfill({ response, body });
  });
  await page.route("**/src/search/designSearch.js", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace(/function designSearchWindow\([^\n]*\) \{/, '$&\n' +
      '  globalThis.popupReads = (globalThis.popupReads || 0) + 1;\n' +
      '  if (globalThis.failPopup) throw new Error("Injected popup failure", { cause: new Error("Missing reader") });');
    await route.fulfill({ response, body });
  });
}

async function reach(page, index) {
  const box = page.locator("#searchResults");
  const button = box.locator('[data-search-index="' + index + '"]');
  await box.locator("[data-search-index]").first().waitFor();
  await box.evaluate((node, i) => { node.scrollTop = (i - 4) * 48; }, index);
  await button.waitFor();
  assert.ok(await box.locator(".search-result").count() < 24, "bounded result DOM");
  assert.equal(await button.locator(".search-result-label").innerText(), here(index));
  const other = box.locator('[data-search-index="' + (index - 1) + '"]');
  await other.waitFor();
  assert.equal(await other.locator(".search-result-label").innerText(), here(index - 1));
  await button.click();
  await box.waitFor({ state: "hidden" });
  assert.equal(await box.locator(".search-result").count(), 0);
}

async function replayWithKeyboard(page) {
  // Start at command page 3. Home must re-read the evicted first batch
  // and transfer focus from the loading row to its original primary action.
  await page.evaluate(async () => {
    const { createQueryList } = await import("/src/ui/query_list.js");
    const { createQueryStream } = await import("/src/ui/query_stream.js");
    const host = document.createElement("section");
    host.id = "replay";
    host.style.cssText = "position:fixed;inset:10px auto auto 10px;width:220px;height:160px;overflow:auto;z-index:500";
    document.body.append(host);
    const batch = page => Array.from({ length: 20 }, (_, i) => ({ index: page * 20 + i }));
    const list = createQueryList({ host, label: "Replay", estimate: 32, onFailure: e => { throw e; },
      renderRow: i => '<div style="height:32px"><button data-replay="' + i + '">' + i + '</button></div>' });
    const rows = createQueryStream({ pageSize: 20, initial: { page: 2, items: batch(2), nextCursor: null },
      read: async page => ({ items: batch(page) }), current: () => host.isConnected, onChange: list.update });
    list.update(rows);
    list.goTo(40, true);
  });
  await page.keyboard.press("Home");
  await page.locator('#replay [data-replay="0"]:focus').waitFor();
  await page.keyboard.press("ArrowDown");
  await page.locator('#replay [data-replay="1"]:focus').waitFor();
  await page.locator("#replay").evaluate(host => host.remove());
}

async function scrollAndDismiss(page, mount, search) {
  const box = page.locator("#searchResults");
  await box.locator('[data-search-index="0"]').waitFor();
  // Native Tab can expose just the button and leave part of the row behind
  // the sticky footer. Both actions must remain usable with the keyboard.
  const initialReads = await page.evaluate(() => globalThis.popupReads);
  await page.keyboard.press("Tab"); // Clear
  for (let index = 0; index <= 8; index++) {
    await page.keyboard.press("Tab");
    const focused = box.locator(`[data-search-index="${index}"]:focus`);
    assert.equal(await focused.count(), 1);
    assert.equal(await search.getAttribute("aria-activedescendant"), "search-result-" + index);
    await page.keyboard.press("Tab");
  }
  const add = box.locator('[data-search-actions="8"]');
  await page.keyboard.press("Enter");
  assert.equal(await add.getAttribute("aria-expanded"), "true");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  await mount.locator('[data-node-id="cell:probe_008"].is-selected').waitFor();
  assert.equal(await page.evaluate(() => globalThis.popupReads), initialReads);
  await search.focus();
  // A small wheel movement can leave the focused native button mounted
  // in overscan, well above the visible window. Neither key may click it.
  const first = box.locator('[data-search-index="0"]');
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  assert.ok(await first.evaluate(button => button === document.activeElement));
  const reads = await page.evaluate(() => globalThis.popupReads);
  await box.hover();
  await page.mouse.wheel(0, 100);
  await page.waitForFunction(() => {
    const box = document.querySelector("#searchResults");
    const row = box.querySelector('[data-search-index="0"]');
    return row && row.getBoundingClientRect().bottom < box.getBoundingClientRect().top &&
      !document.querySelector("#searchInput").hasAttribute("aria-activedescendant");
  });
  for (const key of ["Enter", "Space"]) {
    await page.keyboard.press(key);
    assert.equal(await box.isVisible(), true, key);
    assert.equal(await search.inputValue(), "probe_");
  }
  await page.keyboard.press("ArrowDown");
  const recovered = box.locator(".is-active [data-search-index]:focus");
  assert.ok(Number(await recovered.getAttribute("data-search-index")) > 0);
  assert.equal(await page.evaluate(() => globalThis.popupReads), reads);
  await page.keyboard.press("Escape");
  await search.press("ArrowDown");
  await box.hover();
  await page.mouse.wheel(0, 960);
  await box.locator('[data-search-index="24"]').waitFor();
  await search.press("Enter");
  assert.equal(await box.isVisible(), true);
  assert.equal(await search.getAttribute("aria-activedescendant"), null);
  for (const key of ["ArrowUp", "ArrowDown", "PageDown", "PageUp"]) {
    await search.press(key);
    const row = box.locator(".is-active[aria-current=true]");
    assert.equal(await row.getAttribute("id"), await search.getAttribute("aria-activedescendant"));
    assert.ok(await row.evaluate(node => {
      const parent = node.closest("#searchResults").getBoundingClientRect();
      const r = node.getBoundingClientRect();
      return r.top >= parent.top - 1 && r.bottom <= parent.bottom + 1;
    }), key);
  }
  const name = await box.locator(".is-active .search-result-label").textContent();
  assert.notEqual(name, here(0));
  await search.press("Enter");
  await mount.locator('[data-node-id="cell:' + name + '"].is-selected').waitFor();
  for (const target of [box.locator("[data-search-index]").first(), page.locator("#searchClearButton")]) {
    await search.press("ArrowDown");
    await target.focus();
    const reads = await page.evaluate(() => globalThis.popupReads);
    assert.ok(reads > 0);
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(() => globalThis.popupReads), reads);
    assert.ok(await search.evaluate(input => input === document.activeElement));
    assert.ok(await box.isHidden());
    assert.equal(await search.inputValue(), "probe_");
  }
  await search.press("ArrowDown");
}

async function netlist({ page, mount }) {
  await replayWithKeyboard(page);
  await importDesign(page, "bank.v", source);
  await mount.locator('[data-node-id="cell:probe_024"]').waitFor();
  const search = page.locator("#searchInput");
  await search.fill("probe_");
  await scrollAndDismiss(page, mount, search);
  await reach(page, 24);
  await mount.locator('[data-node-id="cell:probe_024"].is-selected').waitFor();
  await page.locator("#showPathButton").click();
  const find = page.locator("#pathFind");
  const list = page.locator("#pathCandidates");
  await find.fill("probe_");
  const status = list.locator(".query-progress");
  await page.waitForFunction(() => document.querySelector("#pathCandidates").innerText.includes("20 loaded"));
  await page.locator(".path-editor").evaluate(el => { el.scrollTop = 16 * 68; });
  const retry = list.getByRole("button", { name: "Retry" });
  await retry.waitFor();
  const start = index => list.locator('[data-path-action="starts"][data-index="' + index + '"]');
  await start(19).waitFor();
  assert.equal(await list.locator('[data-list-index="19"]').getAttribute("aria-setsize"), "-1");
  const retained = await start(19).elementHandle();
  await retry.click();
  await start(20).waitFor();
  assert.ok(await retained.evaluate(el => el.isConnected), "keep the preceding endpoint while appending");
  assert.match(await status.textContent(), /40 loaded/);
  const target = await start(20).evaluate(el => el.closest(".path-row").firstElementChild.firstChild.nodeValue.trim());
  await start(20).click();
  assert.ok((await page.locator("#pathDraft").textContent()).includes(target));
  assert.equal(await page.locator("#pathPanel[data-enabled]").count(), 0);
  await find.fill("probe_010");
  await list.getByText("probe_010", { exact: false }).first().waitFor();
  assert.ok((await page.locator("#pathDraft").textContent()).includes(target));
  await page.locator("#toggleNavigatorButton").click();
  await page.waitForFunction(() => !document.querySelector("#pathCandidates [data-continuous-list]"));
  await page.locator("#toggleNavigatorButton").click();
  await list.getByText("probe_010", { exact: false }).first().waitFor();
  assert.ok((await page.locator("#pathDraft").textContent()).includes(target));
  await find.fill("probe_002");
  await list.locator(".path-row").filter({ hasText: "probe_002.A" }).locator('[data-path-action="starts"]').click();
  await page.locator("#pathMessage").filter({ hasText: "Label lookup failed" }).waitFor();
  await find.fill("probe_001");
  await list.getByText("probe_001", { exact: false }).first().waitFor();
  await page.locator("#toggleNavigatorButton").click();
  await page.waitForFunction(() => !document.querySelector("#pathCandidates [data-continuous-list]"));
  await page.locator("#toggleNavigatorButton").click();
  await page.locator("#pathDraft").getByText("probe_002.A", { exact: true }).waitFor();
  assert.equal(await page.locator("#pathMessage").textContent(), "");
  await search.focus();
  await page.evaluate(() => { globalThis.failPopup = true; });
  await search.fill("probe_02");
  const restart = page.locator("#searchResults [data-query-restart]");
  await restart.waitFor();
  await restart.click();
  await page.evaluate(() => { globalThis.failPopup = false; });
  await restart.click();
  await page.locator("#searchResults [data-search-index]").first().waitFor();
  await search.press("Escape");
  for (const [operation, cause] of [["show-path.find", "Lookup unavailable"], ["show-path.inspect", "Missing label"],
    ["search.results", "Missing reader"]]) {
    const { visible: [record], entries } = await readFailureLog(page, "error", operation, 1);
    assert.equal(record.operation, operation);
    assert.ok(record.documentId && record.code && record.error.stack);
    assert.equal(record.error.cause.message, cause);
    const exported = entries.filter(row => row.details?.operation === operation);
    assert.equal(exported.length, 1);
    assert.deepEqual(exported[0].details, record);
    assert.equal(JSON.stringify(record).includes("probe_"), false, "omit raw terms");
  }
}

async function aig({ page }) {
  const blif = ".model ports\n.inputs " + inputs.join(" ") + "\n.outputs z\n.names probe_100 z\n1 1\n.end\n";
  await page.locator("#aigFileInput").setInputFiles(file("ports.blif", blif));
  await page.locator("#schematicMount [data-aig-node]").first().waitFor();
  await page.locator("#searchInput").fill("probe_");
  await reach(page, 100);
  await page.locator('#domainInspector [data-aig-inspected-id="n101"]').waitFor();
  await page.locator('#domainInspector [data-aig-inspector-tab="source"]').click();
  assert.match(await page.locator("#domainInspector").innerText(), /probe_100/);
}

async function failSide(page) {
  await page.route("**/src/app/workbench_search_scope.js", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("const entries = (readSideIndex ?",
      'if (side === "right" && globalThis.failRightIndex) throw new Error("Injected index failure", ' +
      '{ cause: new Error("Test index offline") }); $&');
    await route.fulfill({ response, body });
  });
}

async function partial({ page }) {
  const sample = side => `module ${side}(input a, output y); BUF u_${side}(.A(a),.Y(y)); endmodule`;
  await importDesign(page, "search.v", sample("left") + "\n" + sample("right"));
  await page.locator('#schematicMount [data-node-id="cell:u_left"]').waitFor();
  await page.locator("#compareButton").click();
  await page.locator('#rightSchematicMount [data-node-id="cell:u_right"]').waitFor();
  const input = page.locator("#searchInput"), results = page.locator("#searchResults");
  const retry = results.getByRole("button", { name: "Retry" });
  await input.fill("nothing_here");
  await results.getByText(/No matches in the current search scope/).waitFor();
  await page.evaluate(() => { window.failRightIndex = true; });
  await input.fill("u_left");
  await results.locator(".search-result").filter({ hasText: "u_left" }).waitFor();
  await results.getByText(/Partial search.*Compare B structural index unavailable/).waitFor();
  await input.fill("u_right");
  await retry.waitFor();
  assert.doesNotMatch(await results.innerText(), /No matches/);
  assert.equal(await results.locator(".search-result").count(), 0);
  await page.evaluate(() => { window.failRightIndex = false; });
  await retry.click();
  await results.locator(".search-result").filter({ hasText: "u_right" }).waitFor();
  assert.equal(await retry.count(), 0);
  await input.press("Escape");
  const { visible, entries } = await readFailureLog(page, "error", "Compare search indexing failed", 1);
  assert.deepEqual(entries.filter(item => item.details?.code === "search.compare-index-failed").map(item => item.details), visible);
  assert.equal(visible[0].side, "right");
  assert.equal(visible[0].operation, "search.compare.index");
  assert.match(visible[0].error.stack, /Injected index failure/);
  assert.equal(visible[0].error.cause.message, "Test index offline");
}

await runInspectorCases({ run: netlist, setup: delayAndFail, viewport }, { run: aig, viewport },
  { run: partial, setup: failSide, viewport });
console.log("Search Netlist 25 / AIG 101, Worker endpoint 21, retry, draft retention and JSONL passed");
