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
      '      if (query.term === "probe_" && query.page === 0) globalThis.failNext = true;'
    ].join("\n"));
    await route.fulfill({ response, body });
  });
  await page.route("**/src/search/designSearch.js", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace(/function designSearchWindow\([^\n]*\) \{/, '$&\n' +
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

async function netlist({ page, mount }) {
  await replayWithKeyboard(page);
  await importDesign(page, "bank.v", source);
  await mount.locator('[data-node-id="cell:probe_024"]').waitFor();
  const search = page.locator("#searchInput");
  await search.fill("probe_");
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
  for (const [operation, cause] of [["show-path.find", "Lookup unavailable"], ["search.results", "Missing reader"]]) {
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

await runInspectorCases({ run: netlist, setup: delayAndFail, viewport }, { run: aig, viewport });
console.log("Search Netlist 25 / AIG 101, Worker endpoint 21, retry, draft retention and JSONL passed");
