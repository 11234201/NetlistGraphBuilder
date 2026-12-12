import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = ["top", "peer"].map(name => `module ${name}(input d,output y,z,q);
  wire a,b; assign a=1'b0; assign b=1'b0;
  assign y=a&d; assign z=b|d; assign q=d&1'b0;
endmodule`).join("\n");
async function paste(page) {
  await page.locator("#schematicMount svg").waitFor();
  await page.evaluate(text => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    window.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, source);
}

async function ready(page, compare = false) {
  try {
    await page.locator("#statusBar").filter({ hasText: compare ? "Compare ready" : /Ready.*AnchorLayered|Loaded pasted Verilog/ }).waitFor();
    await page.waitForFunction(compare => (compare ? ["leftSchematicMount", "rightSchematicMount"] : ["schematicMount"])
      .every(id => document.querySelectorAll(`#${id} .node.constant`).length === 3), compare);
  } catch (error) {
    throw new Error(`${error.message}\nStatus: ${await page.locator("#statusBar").textContent()}\nLog: ${await page.locator("#processLogList").textContent()}`, { cause: error });
  }
}

async function select(page, selector, value) {
  const target = page.locator(selector);
  for (const menu of await target.locator("xpath=ancestor::details").all()) {
    if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
  }
  await target.selectOption(value);
  if (await page.locator("#settingsMenu").evaluate(element => element.open)) await page.locator("#settingsMenu > summary").click();
}

await runBrowserTest(async ({ browser, url }) => {
  // Reproduce the pre-fix display projection at its real owning boundary. The
  // native Worker, validator, fallback and Process Log remain production code.
  const failing = await browser.newPage({ acceptDownloads: true });
  failing.setDefaultTimeout(15000);
  await failing.route("**/src/domains/netlist/constant_driver_projection.js", route => route.fulfill({
    contentType: "text/javascript", body: "export function projectConstantDrivers(graph) { return graph; }"
  }));
  await failing.goto(url);
  await paste(failing);
  const row = failing.locator("#processLogList li.level-error").filter({ hasText: "foreign-wire-overlap" });
  await row.waitFor({ state: "attached" });
  if (!await failing.locator("#processLogList").isVisible()) await failing.locator("#toggleProcessLogButton").click();
  await row.locator("summary").click();
  const details = JSON.parse(await row.locator("pre").textContent());
  assert.equal(details.operation, "layout.provider");
  assert.equal(details.code, "layout.provider-failed");
  assert.equal(details.provider, "native-layered");
  assert.equal(details.fallbackProvider, "elk-layered");
  assert.equal(details.view, "single");
  assert.equal(details.moduleName, "top");
  assert.equal(details.outcome, "fallback");
  assert.ok(details.documentId && Number.isInteger(details.requestId));
  assert.equal(details.error.name, "AnchorLayeredPhaseError");
  assert.equal(details.error.code, "foreign-wire-overlap");
  assert.match(details.error.stack, /validateRoutes/);
  assert.match(details.error.stack, /workspace_compute_worker|measured_anchor_layout|anchor_layered/);
  assert.equal(details.error.diagnostic.entityIds.length, 2);
  assert.match(details.error.diagnostic.detail, /^sharedPort=source;segments=/);
  const pending = failing.waitForEvent("download");
  await failing.locator("#exportProcessLogButton").click();
  const records = (await readFile(await (await pending).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  const failures = records.filter(entry => entry.details?.error?.code === "foreign-wire-overlap");
  assert.equal(failures.length, 1);
  assert.deepEqual(failures[0].details, details);
  await failing.close();

  const page = await browser.newPage({ viewport: { width: 1440, height: 980 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(url);
  await paste(page);
  await ready(page);
  if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
  for (const compare of [false, true]) {
    if (compare) {
      await page.locator("#compareButton").click();
      await ready(page, true);
    }
    for (const mode of ["bits", "bus"]) {
      await select(page, "#netlistConnectionModeSelect", mode);
      await ready(page, compare);
      await page.waitForFunction(({ mode, compare }) => {
        const saved = JSON.parse(sessionStorage.getItem("netlistGraphBuilder.session.v2") || "null");
        return compare ? ["left", "right"].every(side => saved?.comparePresentationPolicies?.[side]?.connectionMode === mode)
          : saved?.presentationPolicy?.connectionMode === mode;
      }, { mode, compare });
      for (const mount of compare ? ["leftSchematicMount", "rightSchematicMount"] : ["schematicMount"]) {
        assert.equal(await page.locator(`#${mount} .node.constant`).count(), 3);
        assert.ok(await page.locator(`#${mount} .edge .wire-hit-area`).count() > 0);
      }
      assert.equal(await page.locator("#layoutProviderSelect").inputValue(), "native-layered");
      assert.equal(await page.locator("#gateSymbolModeSelect").inputValue(), "conventional");
      assert.equal(await page.locator("#processLogList li.level-error").count(), 0);
    }
  }
  assert.deepEqual(errors, []);
  await page.close();
}, { root, chromium, executablePath: process.env.NGB_CHROME });

console.log("Constant aliases: Single/Compare Buses/Bits use AnchorLayered; original Worker fallback diagnostics survive Log and JSONL.");
