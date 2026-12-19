import assert from "node:assert/strict";
import { importDesign, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

const source = ["alpha", "beta"].map(name => `module ${name}(input a, output y);
  wire spare, empty_${name}, n;
  BUF first_${name}(.A(a),.Y(n)); BUF last_${name}(.A(n),.Y(y));
endmodule`).join("\n");

async function injectFailure(page) {
  await page.route("**/src/app/searchLocatePolicy.js", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace(/function netFocusIssue\([^)]*\) \{/, `$&
      if (globalThis.failNetFocus) throw new Error("Injected net lookup", { cause: new Error("Missing signal index") });`);
    await route.fulfill({ response, body });
  });
}

async function add(page, term, suffix) {
  const search = page.locator("#searchInput");
  await search.fill(term);
  const row = page.locator("#searchResults .search-result").filter({ hasText: suffix }).first();
  await row.locator("[data-search-actions]").click();
  await row.locator("[data-search-add-index]").click();
  assert.equal(await search.inputValue(), term);
}

async function checkEmpty(page, term, moduleName, scope, selector) {
  const before = await page.locator(selector).elementHandles();
  assert.ok(before.length);
  await add(page, term, moduleName);
  await page.waitForFunction(expected => document.querySelector("#statusBar").textContent.includes(expected),
    `${scope}: Net ${term} has no traceable connections`);
  assert.ok(await page.locator("#searchResults").isVisible());
  for (const node of before) assert.ok(await node.evaluate(svg => svg.isConnected), "Kept the committed canvas");
  await page.keyboard.press("Escape");
}

async function checkFocus({ page, mount }) {
  await importDesign(page, "focus.v", source);
  await mount.locator('[data-node-id="cell:first_alpha"]').waitFor();
  await checkEmpty(page, "empty_alpha", "alpha", "alpha", "#schematicMount svg");
  await checkEmpty(page, "empty_beta", "beta", "beta", "#schematicMount svg");
  assert.ok(await page.locator("#moduleBackButton").isDisabled(), "Empty nets must not create history");
  assert.equal(await page.locator("#moduleHierarchyCurrent").textContent(), "alpha");

  await page.locator("#compareButton").click();
  await page.locator('#leftSchematicMount [data-node-id="cell:first_alpha"]').waitFor();
  await page.locator('#rightSchematicMount [data-node-id="cell:first_beta"]').waitFor();
  await checkEmpty(page, "spare", "alpha", "A · alpha", "#compareMount svg");
  await checkEmpty(page, "spare", "beta", "B · beta", "#compareMount svg");
  await page.locator("#moduleBackButton").click();
  await mount.locator('[data-node-id="cell:first_alpha"]').waitFor();
  assert.ok(await page.locator("#moduleBackButton").isDisabled(), "Only Enter Compare added history");
  await page.evaluate(() => { globalThis.failNetFocus = true; });
  await add(page, "empty_alpha", "alpha");
  assert.match(await page.locator("#statusBar").textContent(), /Could not check net connections/);
  await page.keyboard.press("Escape");
  const { visible: [details], entries } = await readFailureLog(page, "error", "Net connection lookup failed", 1);
  assert.equal(details.code, "search.net-connections-failed");
  assert.equal(details.operation, "search.focus");
  assert.equal(details.moduleName, "alpha");
  assert.ok(details.documentId && details.error.stack && details.retainedPreviousView);
  assert.equal(details.error.cause.message, "Missing signal index");
  const errors = entries.filter(entry => entry.level === "error");
  assert.equal(errors.length, 1);
  assert.deepEqual(errors[0].details, details);
}

async function checkPorts({ page, mount }) {
  const padding = Array.from({ length: 510 }, (_, i) => `wire n${i}; BUF u${i}(.A(spare),.Y(n${i}));`).join("\n");
  await importDesign(page, "ports.v", `module large(input probe_in, spare, isolated, input [3:0] bus_in,
      output probe_out, output [3:0] bus_out);
    BUF first(.A(probe_in),.Y(probe_out)); assign bus_out = bus_in;
    ${padding}
  endmodule
  module peer(input p, output q); BUF untouched(.A(p),.Y(q)); endmodule`);
  await page.waitForFunction(() => document.querySelector("#moduleHierarchyCurrent").textContent === "large");
  const search = page.locator("#searchInput");
  const locate = async (target, name, keyboard, side = "") => {
    assert.equal(await target.locator(`[data-port-name="${name}"]`).count(), 0);
    await search.fill(name);
    const button = page.locator("#searchResults .search-result-main" + side).filter({ hasText: /port/i }).first();
    await button.waitFor();
    if (keyboard) await search.press("Enter");
    else await button.click();
    await target.locator(`[data-port-name="${name}"].is-selected`).waitFor();
    assert.equal(await target.locator('[data-node-id="cell:u509"]').count(), 0);
  };
  await locate(mount, "probe_out", true);
  await mount.locator('[data-node-id="cell:first"]').waitFor();
  await locate(mount, "isolated", false);
  await locate(mount, "bus_in", true);
  await page.locator("#compareButton").click();
  const left = page.locator("#leftSchematicMount");
  const peer = page.locator('#rightSchematicMount [data-node-id="cell:untouched"]');
  await peer.waitFor();
  await locate(left, "probe_in", false, '[data-search-side="left"]');
  await left.locator('[data-node-id="cell:first"]').waitFor();
  await locate(left, "isolated", true, '[data-search-side="left"]');
  await peer.waitFor();
}

await runInspectorCases({ run: checkFocus, setup: injectFailure }, { run: checkPorts });
console.log("Unconnected nets preserve Single and Compare search, canvas, history and diagnostics");
console.log("Hidden ports open as Focused roots in Single and Compare");
