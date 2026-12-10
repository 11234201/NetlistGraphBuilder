import { debugEditingUrl } from "./debug_editing_helpers.mjs";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const output = process.env.NGB_RTL_SCREENSHOTS;
if (output) await mkdir(output, { recursive: true });
const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
const evidence = value => ({ value, source: "rtl-symbol-test-upstream" });
const config = JSON.stringify({ kind: "netlist-cell-config", version: 1, cells: {}, operatorProfiles: { properties: {
  OP_DFF: { clockEdge: evidence("falling"), resetKind: evidence("async"), resetPolarity: evidence("active-low"), resetValue: evidence("0") },
  OP_TRIBUF: { enablePolarity: evidence("active-low") }
} } });
const register = name => `module ${name}(input clk,rst_n,en,input [7:0] d,output reg [7:0] q,output q2,qn2);
  always_ff @(negedge clk or negedge rst_n) if (!rst_n) q<=8'hA5; else if(en) q<=d;
  OP_DFF u_dual(.D(d[0]),.CLK(clk),.RST(rst_n),.Q(q2),.QN(qn2));
endmodule`;
const gates = `module gates(input a,b,output y_buf,y_inv,y_xor,y_xnor,y_nand,y_nor);
  BUF u_buf(.A(a),.Y(y_buf)); INV u_inv(.A(a),.Y(y_inv));
  XOR2 u_xor(.A(a),.B(b),.Y(y_xor)); XNOR2 u_xnor(.A(a),.B(b),.Y(y_xnor));
  NAND2 u_nand(.A(a),.B(b),.Y(y_nand)); NOR2 u_nor(.A(a),.B(b),.Y(y_nor));
endmodule`;
const tristate = "module tristate(input a,en,output y); OP_TRIBUF u_tri(.A(a),.EN(en),.Y(y)); endmodule";
async function reveal(target) {
  for (const menu of await target.locator("xpath=ancestor::details").all()) {
    if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
  }
}
async function select(page, id, value) {
  const target = page.locator(id); await reveal(target); await target.selectOption(value);
  if (await page.locator("#settingsMenu").evaluate(element => element.open)) await page.locator("#settingsMenu > summary").click();
}

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1100 }, acceptDownloads: true });
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(debugEditingUrl(url));
  await page.locator("#cellConfigInput").setInputFiles(file("rtl-cell-config.json", config));
  for (const provider of [DEFAULT_LAYOUT_PROVIDER_ID, "elk-layered"]) {
    for (const [name, source] of [["registers", register("registers") + "\n" + register("peer")], ["gates", gates], ["tristate", tristate]]) {
      await page.locator("#fileInput").setInputFiles(file(`${name}.v`, source));
      const mount = page.locator("#schematicMount");
      const owner = name === "registers" ? '[data-operator-family="DFF"]' : name === "tristate" ? '[data-operator-family="TRIBUF"]' : '[data-node-id="cell:u_xor"]';
      await mount.locator(owner).first().waitFor();
      await select(page, "#layoutProviderSelect", provider);
      if (name === "gates") {
        await page.locator("#timingInput").setInputFiles(file("gates-timing.txt", "@module gates\npoint slack kind\ny_xor -0.5 net"));
        await mount.locator('[data-node-id="cell:u_xor"] .timing-badge').waitFor();
      }
      for (const mode of ["rectangle", "conventional"]) {
        await select(page, "#gateSymbolModeSelect", mode);
        await mount.locator(owner).first().waitFor();
        if (name === "gates") await page.waitForFunction(conventional =>
          Boolean(document.querySelector('#schematicMount [data-node-id="cell:u_xor"] .gate-extra-shape')) === conventional,
        mode === "conventional");
        if (name === "tristate") await mount.locator(`${owner} ${mode === "conventional" ? "polygon" : "rect"}.node-shape`).waitFor();
        await page.locator("#fitButton").click();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        if (name === "registers") {
          assert.equal(await mount.locator(".pin-clock-triangle").count(), 2);
          assert.ok(await mount.locator(".pin-bubble").count() >= 5);
          assert.match(await mount.textContent(), /ARST/);
          assert.match(await mount.textContent(), /8'hA5/);
        } else if (name === "gates") {
          assert.equal(await mount.locator('[data-node-id="cell:u_xor"] .timing-badge').count(), 1);
          if (mode === "conventional") assert.equal(await mount.locator('[data-node-id="cell:u_xor"] .gate-extra-shape').count(), 1);
        } else if (mode === "conventional") {
          assert.equal(await mount.locator(`${owner} polygon.node-shape`).count(), 1);
          assert.equal(await mount.locator(`${owner} .pin-bubble`).count(), 1);
        }
        if (output) await mount.screenshot({ path: join(output, `${name}-${provider}-${mode}.png`), animations: "disabled" });
        const exportButton = page.locator("#exportSvgButton"); await reveal(exportButton);
        const download = page.waitForEvent("download"); await exportButton.click();
        const svg = await readFile(await (await download).path(), "utf8");
        assert.match(svg, /xmlns="http:\/\/www.w3.org\/2000\/svg"/);
        if (name === "registers") assert.match(svg, /pin-clock-triangle/);
        if (output) {
          await writeFile(join(output, `${name}-${provider}-${mode}.svg`), svg);
          const preview = await browser.newPage({ viewport: { width: 1600, height: 1100 } });
          await preview.setContent(svg);
          await preview.locator("svg").screenshot({ path: join(output, `${name}-${provider}-${mode}-export.png`), animations: "disabled" });
          await preview.close();
        }
        if (await page.locator("#fileMenu").evaluate(element => element.open)) await page.locator("#fileMenu > summary").click();
      }
      if (name === "registers") {
        const dff = mount.locator('[data-operator-family="DFF"]').first();
        await page.locator("#adjustLayoutButton").click();
        const bounds = await dff.locator(".node-shape").boundingBox();
        await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
        await page.mouse.down();
        await page.mouse.move(bounds.x + bounds.width / 2 + 38, bounds.y + bounds.height / 2 + 22, { steps: 4 });
        await page.mouse.up();
        assert.equal(await mount.locator(".pin-clock-triangle").count(), 2);
        await page.locator("#adjustLayoutButton").click();
        const reset = page.locator("#resetLayoutButton"); await reveal(reset); await reset.click();
        if (await page.locator("#settingsMenu").evaluate(element => element.open)) await page.locator("#settingsMenu > summary").click();
        await page.locator("#compareButton").click();
        await page.locator("#statusBar").filter({ hasText: "Compare ready" }).waitFor();
        for (const id of ["leftSchematicMount", "rightSchematicMount"]) assert.equal(await page.locator(`#${id} .pin-clock-triangle`).count(), 2);
        await page.locator("#compareButton").click();
      }
    }
  }
  assert.deepEqual(errors, []);
  await page.close();
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });
console.log(`RTL/gate symbol gallery, Timing, Adjust, Compare and offline SVG passed; default provider=${DEFAULT_LAYOUT_PROVIDER_ID}.`);
