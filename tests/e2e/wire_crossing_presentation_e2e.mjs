import assert from "node:assert/strict";
import { readFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";
const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const fixture = await readFile(new URL("../fixtures/mapped/sop/sop_001_mapped.v", import.meta.url), "utf8");
const source = fixture.replace(/module tc\(/, "module left_top(") + "\n" + fixture.replace(/module tc\(/, "module right_top(");

const report = await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  // Inject at the lazy primitive reader. Junction paths can have been
  // compiled already by a separate layout Worker.
  await page.route("**/svgRenderer.js", async route => {
    const response = await route.fetch();
    const signature = "function createEdgePrimitive(edge, crossings, junctionPath, getJunctionRadius) {";
    const source = await response.text();
    assert.ok(source.includes(signature));
    const body = source.replace(signature, signature + `
      if (globalThis.__failJunctionRead) throw new Error("fixture junction read failed", { cause: new Error("fixture geometry cause") });`);
    await route.fulfill({ response, body });
  });
  const click = async selector => {
    const target = page.locator(selector);
    for (const menu of await target.locator("xpath=ancestor::details").all()) {
      if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
    }
    await target.click();
  };
  const ready = async () => page.waitForFunction(() => document.querySelector("#schematicMount svg") &&
    !document.querySelector("#exportSvgButton").disabled && !/^(Layout|Rendering)/.test(document.querySelector("#statusBar").textContent));
  await page.goto(url);
  await page.locator("#schematicMount svg").waitFor();
  await page.locator("#fileInput").setInputFiles({ name: "crossings.v", mimeType: "text/plain", buffer: Buffer.from(source) });
  await page.locator('#schematicMount [data-node-id="cell:_06_"]').waitFor();
  await ready();
  assert.equal(await page.locator("#layoutProviderSelect").inputValue(), "native-layered");
  assert.equal(await page.locator("#schematicMount .wire-bridge").count(), 0);
  assert.ok(await page.locator("#schematicMount .wire-junction").count() > 0);
  const download = page.waitForEvent("download");
  await click("#exportSvgButton");
  const svg = await readFile(await (await download).path(), "utf8");
  assert.doesNotMatch(svg, /class="wire-bridge"/);
  assert.match(svg, /class="wire-junction"/);

  await page.evaluate(() => { globalThis.__failJunctionRead = true; });
  await click("#exportSvgButton");
  const row = page.locator("#processLogList li").filter({ hasText: "SVG export failed: fixture junction read failed" });
  await row.locator("summary").click();
  const failure = JSON.parse(await row.locator("details[open] pre").innerText());
  assert.equal(failure.operation, "export-svg");
  assert.equal(failure.code, "svg.export-failed");
  assert.equal(failure.moduleName, "left_top");
  assert.match(failure.error.stack, /svgRenderer/);
  assert.match(failure.error.cause.stack, /fixture geometry cause/);
  const logDownload = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const jsonl = await readFile(await (await logDownload).path(), "utf8");
  const saved = jsonl.trim().split("\n").map(JSON.parse).filter(entry => entry.details?.code === "svg.export-failed");
  assert.deepEqual(saved.map(entry => entry.details), [failure]);
  await page.evaluate(() => { globalThis.__failJunctionRead = false; });

  await click("#compareButton");
  await page.locator("#leftModuleSelect").selectOption("left_top");
  await page.locator("#rightModuleSelect").selectOption("right_top");
  await click("#applyCompareButton");
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Compare ready"));
  for (const side of ["left", "right"]) {
    assert.equal(await page.locator(`#${side}SchematicMount .wire-bridge`).count(), 0);
    assert.ok(await page.locator(`#${side}SchematicMount .wire-junction`).count() > 0);
  }
  await click("#exitCompareButton");
  await page.locator("#schematicMount svg").waitFor();
  const sample = await page.evaluate(async () => {
    const { buildWireRoutes } = await import("/src/layout/wireRoutes.js");
    const { renderSchematicSvg } = await import("/src/domains/netlist/netlist_scene.js");
    const edge = (id, source, points) => ({ id, source, target: "sink:" + id, net: "same-name", points });
    const edges = [edge("h1", "left", [{ x: 5, y: 50 }, { x: 50, y: 50 }]),
      edge("h2", "left", [{ x: 5, y: 50 }, { x: 100, y: 50 }]),
      edge("v", "top", [{ x: 50, y: 5 }, { x: 50, y: 100 }])];
    const markup = renderSchematicSvg({ nodes: [], edges, layoutProvider: "native-layered", width: 110, height: 110,
      wireRoutes: buildWireRoutes(edges, { measuredRoutes: true }) });
    const panel = document.createElement("div");
    panel.id = "junction-test-preview";
    panel.style.cssText = "position:fixed;inset:80px auto auto 450px;width:440px;height:440px;background:#f4f6f8;z-index:99999";
    panel.innerHTML = markup;
    panel.querySelector("svg").setAttribute("viewBox", "0 0 110 110");
    panel.querySelector("svg").style.cssText = "width:440px;height:440px";
    document.body.append(panel);
    return { wires: panel.querySelectorAll(".wire").length, dots: panel.querySelectorAll(".wire-junction").length,
      gap: [...panel.querySelectorAll(".wire")].some(path => /M 50 5 L 50 44 M 50 56 L 50 100/.test(path.getAttribute("d"))) };
  });
  assert.deepEqual(sample, { wires: 3, dots: 1, gap: true });
  await mkdir(`${root}/dc_runs`, { recursive: true });
  await page.locator("#junction-test-preview").screenshot({ path: `${root}/dc_runs/wire_junction_preview.png` });
  assert.deepEqual(errors, []);
  return { workflow: "single-compare-export-junction-gap-log-details-jsonl", errors, sample };
}, { root, chromium, executablePath: process.env.NGB_CHROME });
console.log(JSON.stringify(report));
