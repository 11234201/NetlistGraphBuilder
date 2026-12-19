import assert from "node:assert/strict";
import { importDesign, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

const source = `
module top(input clk,en,output y);
  wire bus;
  BUF z_driver(.A(clk),.Y(bus));
  ${Array.from({ length: 513 }, (_, i) => `wire y${i}; BUF a${i}(.A(bus),.Y(y${i}));`).join("\n")}
  BUF zz(.A(en),.Y(y));
endmodule
module top_copy(input clk,en,output y); BUF other(.A(en),.Y(y)); endmodule`;

async function add(page, term) {
  await page.locator("#searchInput").fill(term);
  const row = page.locator(`#searchResults .search-result[title="${term}"]`).first();
  await row.locator("[data-search-actions]").click();
  await row.locator("[data-search-add-index]").click();
}

async function run({ page, mount }) {
  await importDesign(page, "fanout.v", source);
  for (const side of [mount, page.locator("#leftSchematicMount")]) {
    if (side !== mount) await page.locator("#compareButton").click();
    await side.locator(".search-first-empty").waitFor();
    await add(page, "bus");
    await side.locator('[data-node-id="cell:z_driver"]').waitFor({ state: "attached" });
    await add(page, "zz");
    await side.locator('.focused-root-active[data-node-id="cell:zz"]').waitFor({ state: "attached" });
    assert.equal(await side.locator('.node[data-node-id="cell:z_driver"]').count(), 1);
    assert.equal(await side.locator('.node[data-node-id^="cell:a"]').count(), 510);
  }
  const { visible, entries } = await readFailureLog(page, "warning", "Focused omitted 3 net endpoint", 2);
  const warnings = entries.filter(e => e.details?.code === "netlist.focused.seed-budget" &&
    e.details.diagnostics[0].omittedNetEndpoints === 3);
  assert.deepEqual(warnings.map(e => e.details), visible);
  assert.deepEqual(visible.map(d => d.view), ["single", "compare"]);
  assert.equal(visible[1].side, "left");
  assert.ok(visible.every(d => d.documentId && d.moduleName === "top" && d.requestId));
  assert.deepEqual(entries.filter(e => e.level === "error"), []);
}

async function focusedBuses({ page, mount }) {
  const taps = (name, width) => Array.from({ length: width }, (_, i) =>
    `wire y_${name}${i}; BUF d_${name}${i}(.A(clk),.Y(${name}[${i}]));
     BUF q_${name}${i}(.A(${name}[${i}]),.Y(y_${name}${i}));`).join("\n");
  await importDesign(page, "buses.v", `module top(input clk); wire [255:0] alpha; wire [1:0] zeta;
    ${taps("alpha", 256)} ${taps("zeta", 2)} endmodule`);
  await mount.locator(".search-first-empty").waitFor();
  await add(page, "alpha");
  await mount.locator('[data-node-id="cell:q_alpha0"]').waitFor({ state: "attached" });
  await add(page, "zeta");
  for (const id of ["d_zeta0", "q_zeta0", "d_alpha0", "q_alpha0"]) {
    await mount.locator(`[data-node-id="cell:${id}"]`).waitFor({ state: "attached" });
  }
  assert.equal(await mount.locator('.node[data-node-id^="cell:"]').count(), 512);
  const { visible: [details] } = await readFailureLog(page, "warning", "Focused omitted 4 net endpoint", 1);
  assert.equal(details.code, "netlist.focused.seed-budget");
}

await runInspectorCases({ run, timeout: 45000 }, { run: focusedBuses, timeout: 45000 });
console.log("Focused retained the real driver, active root and scoped endpoint warnings in Single and Compare");
