import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = [["top", 8], ["peer", 12]].map(([name, width]) => `module ${name}(
  input [${width - 1}:0] lhs, rhs, input [3:0] base, delta, output same, output [3:0] sum);
  assign same = lhs == rhs;
  assign sum = (base + delta);
endmodule`).join("\n");

async function wirePoint(mount, signal) {
  // Select the actual stroke even when the layout could not place a wire label.
  const paths = mount.locator(`.edge[data-net^="${signal}"] .wire-hit-area`);
  await paths.first().waitFor({ state: "attached" });
  return paths.evaluateAll(items => {
    const path = items.reduce((a, b) => a.getTotalLength() > b.getTotalLength() ? a : b);
    const center = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM());
    return { x: center.x, y: center.y };
  });
}

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1200 }, acceptDownloads: true });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/src/analysis/signal_inspection.js", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("export function inspectPinSignals(", "function readPinSignals(");
    await route.fulfill({ response, body: body + `
      export function inspectPinSignals(...args) {
        if (globalThis.failPinSignals) throw Object.assign(new Error("Injected pin signal failure", {
          cause: new Error("Original pin signal cause")
        }), { code: "TEST_PIN_SIGNALS" });
        return readPinSignals(...args);
      }
    ` });
  });
  const inspector = page.locator("#selectionDetails");
  const tab = name => inspector.locator(`[data-inspector-tab="${name}"]`).click();
  const attributes = inspector.locator("[data-object-attributes] [data-inspector-signals]");
  const connections = inspector.locator("[data-object-connections] [data-inspector-signals]");
  const operator = (mount, family) => mount.locator(`[data-operator-family="${family}"] .node-shape`).first();
  const eqPins = width => [["A", width + " bits", "lhs[" + (width - 1) + ":0]"],
    ["B", width + " bits", "rhs[" + (width - 1) + ":0]"], ["Y", "1 bit", "same"]];
  const addPins = [["A", "4 bits", "base[3:0]"], ["B", "4 bits", "delta[3:0]"], ["Y", "4 bits", "sum[3:0]"]];
  const checkPins = async (section, expected) => {
    await section.waitFor();
    assert.equal(await inspector.locator('[data-inspection-list="pin-signals"]').count(), 1);
    const pins = await section.locator('.pin-signal-table > tbody > tr').evaluateAll(rows => rows.map(row =>
      [row.querySelector("th code").textContent, row.cells[1].textContent, row.cells[2].textContent]));
    assert.deepEqual(pins, expected);
  };
  try {
    const entry = new URL(url);
    entry.searchParams.set("renderer", "svg");
    await page.goto(entry.href);
    await page.locator("#fileInput").setInputFiles({ name: "signals.v", mimeType: "text/plain", buffer: Buffer.from(source) });
    await operator(page.locator("#schematicMount"), "EQ").waitFor();
    for (const [id, width] of [["schematicMount", 8], ["rightSchematicMount", 12]]) {
      if (id === "rightSchematicMount") {
        await page.locator("#compareButton").click();
        await page.locator("#statusBar").filter({ hasText: "Compare ready" }).waitFor();
      }
      const mount = page.locator("#" + id);
      for (const [family, expected] of [["ADD", addPins], ["EQ", eqPins(width)]]) {
        await page.locator("#fitButton").click();
        await operator(mount, family).click();
        await tab("connections");
        await checkPins(connections, expected);
        assert.equal(await attributes.count(), 0);
        assert.ok(await connections.locator("[data-selection-target-id]").count());
        await tab("attributes");
        await checkPins(attributes, expected);
        assert.equal(await connections.count(), 0);
        assert.equal(await attributes.locator("[data-selection-target-id]").count(), 0);
      }
      for (const signal of ["lhs", "rhs"]) {
        await page.locator("#fitButton").click();
        const point = await wirePoint(mount, signal);
        await page.mouse.click(point.x, point.y);
        await inspector.locator("[data-selection-label]").filter({ hasText: signal }).waitFor();
        await tab("attributes");
        for (const section of [inspector.locator("[data-inspector-summary]"), attributes]) {
          await section.waitFor();
          const text = await section.innerText();
          assert.ok(text.includes(signal) && text.includes(`${width} bits`), text);
        }
      }
    }

    const eq = operator(page.locator("#rightSchematicMount"), "EQ");
    await page.locator("#fitButton").click();
    await page.evaluate(() => { globalThis.failPinSignals = true; });
    await eq.click();
    await eq.click();
    await tab("connections");
    await inspector.locator('[data-inspection-list="connections"]').filter({ hasText: "lhs" }).waitFor();
    if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
    const warning = page.locator("#processLogList li.level-warning").filter({ hasText: "netlist.pin-signals-unavailable" });
    await warning.first().waitFor();
    assert.equal(await warning.count(), 1);
    await warning.locator("summary").click();
    const details = JSON.parse(await warning.locator("pre").innerText());
    assert.equal(details.operation, "netlist.inspector.pin-signals");
    assert.equal(details.code, "netlist.pin-signals-unavailable");
    assert.equal(details.moduleName, "peer");
    assert.equal(details.side, "right");
    assert.equal(details.sessionId, "compare:right");
    assert.ok(details.documentId && details.outcome);
    assert.equal(details.error.code, "TEST_PIN_SIGNALS");
    assert.equal(details.error.cause.message, "Original pin signal cause");
    assert.match(details.error.stack, /inspectPinSignals/);
    const download = page.waitForEvent("download");
    await page.locator("#exportProcessLogButton").click();
    const log = (await readFile(await (await download).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
    const failures = log.filter(entry => entry.details?.code === details.code);
    assert.deepEqual(failures.map(entry => entry.details), [details]);
    assert.equal(failures[0].phase, "navigation");
    await page.locator("#closeProcessLogButton").click();
    await page.evaluate(() => { globalThis.failPinSignals = false; });
    await eq.click();
    await tab("attributes");
    await checkPins(attributes, eqPins(12));

    const pins = Array.from({ length: 102 }, (_, i) => ".P" + i + "(a)").join(",");
    const macro = "module large(input [7:0] a, output y); CUSTOM_MACRO one(" + pins + ",.Y(y)); endmodule";
    await page.locator("#fileInput").setInputFiles({ name: "pins.v", mimeType: "text/plain", buffer: Buffer.from(macro) });
    const single = page.locator("#schematicMount");
    await single.locator('[data-node-id="cell:one"] .node-shape').click();
    for (const [name, section] of [["attributes", attributes], ["connections", connections]]) {
      await tab(name);
      assert.equal(await inspector.locator('[data-inspection-list="pin-signals"]').count(), 1);
      const rows = section.locator(".pin-signal-table > tbody > tr");
      await rows.first().waitFor();
      assert.ok(await rows.count() < 100);
      const go = section.locator('[data-inspection-list="pin-signals"] [data-list-go]');
      await go.fill("101");
      await go.press("Enter");
      assert.match(await section.innerText(), /P101\s+input\s+8 bits\s+a\[7:0\]/);
      assert.deepEqual((await rows.locator("th code").allTextContents()).slice(-3), ["P100", "P101", "Y"]);
    }
    await tab("attributes");
    await attributes.locator('.pin-signal-table > tbody > tr[data-list-index="102"]').waitFor();

    // The full-width carrier bypasses three operators. Select the middle
    // of its longest segment, then a short tap of the very same input.
    const span = `module span(input [63:0] data, input [63:0] mask, output [63:0] y, output [7:0] part);
      wire [63:0] a, b, c;
      assign a = data ^ mask;
      assign b = a + mask;
      assign c = b << 2;
      assign y = c | data;
      assign part = data[15:8] ^ mask[7:0];
    endmodule`;
    await page.locator("#fileInput").setInputFiles({ name: "span.v", mimeType: "text/plain", buffer: Buffer.from(span) });
    const probes = [
      [await wirePoint(single, "data[63:0]"), "data[63:0]", 64],
      [await wirePoint(single, "data[15:8]"), "data[15:8]", 8]
    ];
    for (const backend of ["svg", "canvas"]) {
      await page.locator("#rendererSelect").selectOption(backend, { force: true });
      await page.waitForFunction(backend => {
        const view = document.getElementById("schematicMount").__ngbViewportInspect?.();
        return view?.backend === backend && !view.painting;
      }, backend);
      for (const [point, name, width] of probes) {
        await page.mouse.click(point.x, point.y);
        await inspector.locator("[data-selection-label]").filter({ hasText: name }).waitFor();
        await tab("attributes");
        assert.ok((await inspector.locator("[data-inspector-summary]").innerText()).includes(`${width} bits`), backend);
        assert.ok((await attributes.innerText()).includes(`${width} bits`), backend);
      }
    }
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });

console.log("Single and Compare operator inputs, bus selection, pin signal recovery and Log/JSONL passed.");
