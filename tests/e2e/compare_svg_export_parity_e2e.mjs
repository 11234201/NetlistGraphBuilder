import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = [
  "module top(input a,input b,output z); wire p; BUF g1(.A(a),.Y(p)); NAND2 g2(.A(p),.B(b),.Y(z)); endmodule",
  "module peer(input a,input b,output z); wire q,r; BUF g5(.A(a),.Y(r)); INV g3(.A(r),.Y(q)); NOR2 g4(.A(q),.B(b),.Y(z)); endmodule"
].join("\n");

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, acceptDownloads: true });
  const errors = [], downloads = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("download", download => downloads.push(download.suggestedFilename()));
  const entry = new URL(url);
  entry.searchParams.set("renderer", "svg");
  await page.goto(entry.href);
  await page.locator("#schematicMount svg").waitFor();
  await page.locator("#helpButton").click();
  const legend = page.locator("#helpDialog .compare-legend");
  await legend.waitFor();
  const [shared, difference, selected, critical] = await legend.locator("dt").evaluateAll(labels => labels.map(label => {
    const style = getComputedStyle(label, "::before");
    return { color: style.borderTopColor, line: style.borderTopStyle, textColor: style.color };
  }));
  assert.equal(shared.line, "solid");
  assert.equal(difference.line, "dashed");
  assert.match(await legend.innerText(), /instance name/);
  await page.locator("#closeHelpButton").click();

  // Both demonstration XORs carry the shared gate role despite different
  // instance names. Timing and the real selection take visual precedence.
  await page.locator("#compareButton").click();
  const parity = page.locator('#leftSchematicMount [data-node-id="cell:u_parity"].is-compare-match');
  const mix = page.locator('#rightSchematicMount [data-node-id="cell:u_mix"].is-compare-match');
  await mix.waitFor();
  const badge = parity.locator(".timing-badge").first();
  assert.match(await badge.textContent(), /!/);
  assert.equal(await badge.evaluate(node => getComputedStyle(node).fill), critical.textColor);
  await parity.locator(".node-shape").first().click();
  assert.equal(await mix.evaluate(node => node.classList.contains("is-compare-counterpart")), false);
  const outline = parity.locator(".node-selection-outline").first();
  assert.equal(await outline.evaluate(node => getComputedStyle(node).stroke), selected.color);
  await page.locator("#compareButton").click();
  await page.locator("#schematicMount svg").waitFor();
  await page.locator("#fileInput").setInputFiles({
    name: "compare_export.v", mimeType: "text/plain", buffer: Buffer.from(source)
  });
  await page.locator('#schematicMount [data-node-id="cell:g1"]').waitFor();
  await page.locator("#compareButton").evaluate(button => button.click());
  await page.locator('#rightSchematicMount [data-node-id="cell:g4"]').waitFor();
  const rightShared = page.locator('#rightSchematicMount [data-node-id="cell:g5"].is-compare-match .node-shape').first();
  const rightDifferent = page.locator('#rightSchematicMount [data-node-id="cell:g4"].is-compare-unmatched .node-shape').first();
  const stroke = node => [getComputedStyle(node).stroke, getComputedStyle(node).strokeDasharray];
  assert.deepEqual(await rightShared.evaluate(stroke), [shared.color, "none"]);
  assert.deepEqual(await rightDifferent.evaluate(stroke), [difference.color, "5px, 3px"]);

  const dialog = page.locator("#pathReportDialog");
  const closeReport = () => dialog.locator('[data-path-action="close-report"]').click();
  const exportButton = dialog.locator('[data-path-action="export"]');
  async function download(button) {
    const waiting = page.waitForEvent("download");
    await button.evaluate(element => element.click());
    return readFile(await (await waiting).path());
  }
  async function exportSide() {
    await page.locator("#showPathButton").click();
    await dialog.waitFor();
    const bytes = await download(exportButton);
    await closeReport();
    return bytes;
  }

  // Keep the report pinned to side B while A becomes the active selection.
  await page.locator("#showPathButton").click();
  await page.locator("#pathSide").selectOption("right");
  await page.locator("#pathFind").fill("output:z");
  await page.locator("#pathCandidates .path-row").filter({ hasText: /z · output/ })
    .locator('[data-path-action="ends"]').click();
  await page.locator('#pathPanel [data-path-action="apply"]').click();
  await closeReport();
  await page.locator('#rightSchematicMount [data-node-id="input:b"] .node-shape').click();
  await page.locator('#leftSchematicMount [data-node-id="input:a"] .node-shape').click();
  await page.locator('#rightSchematicMount [data-node-id="input:a"].is-compare-counterpart').waitFor();
  const vector = await exportSide();
  assert.match(vector.toString(), /peer · right/);
  const missing = await page.evaluate(svg => {
    const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
    return ['.node.is-selected[data-node-id="input:b"]', '.node.is-compare-counterpart[data-node-id="input:a"]',
      '.node.is-compare-match[data-node-id="cell:g5"]', '.node.is-compare-unmatched[data-node-id="cell:g4"]',
      ".edge.is-compare-match", ".edge.is-compare-unmatched"]
      .filter(selector => !doc.querySelector(selector));
  }, vector.toString());
  assert.deepEqual(missing, [], "The SVG baseline must actually include the local and counterpart selections and both diff roles");

  await page.evaluate(() => {
    window.compareStrokes = new Set();
    const stroke = CanvasRenderingContext2D.prototype.stroke;
    CanvasRenderingContext2D.prototype.stroke = function (...args) {
      window.compareStrokes.add(this.strokeStyle + "/" + this.getLineDash().join(","));
      return stroke.apply(this, args);
    };
  });
  await page.locator("#rendererSelect").selectOption("canvas", { force: true });
  await page.waitForFunction(() => ["left", "right"].every(side => {
    const host = document.querySelector("#" + side + "SchematicMount").__ngbViewportInspect?.();
    return host?.backend === "canvas" && !host.painting;
  }));
  const strokes = await page.evaluate(() => [...window.compareStrokes]);
  for (const expected of ["#476577/", "#a45009/5,3", "#7c3aed/"]) assert.ok(strokes.includes(expected), expected + " in " + strokes);
  assert.ok(vector.equals(await exportSide()), "Canvas and SVG downloads differ for the same committed Compare B path");

  // Fail only the export snapshot read. The live host and the other side must remain usable.
  await page.evaluate(async () => {
    const { getViewportHost, registerViewportHost } = await import("/src/ui/viewport_host.js");
    const mount = document.querySelector("#rightSchematicMount"), host = getViewportHost(mount);
    registerViewportHost(mount, { ...host, getCompareHighlights() {
      registerViewportHost(mount, host);
      throw new Error("Injected Compare export failure", { cause: new Error("Original snapshot cause") });
    } });
  });
  await page.locator("#showPathButton").click();
  await exportButton.click();
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Injected Compare export failure"));
  await closeReport();
  assert.equal(downloads.length, 2, "A failed export must not save a file");
  const jsonl = (await download(page.locator("#exportProcessLogButton"))).toString();
  const failures = jsonl.trim().split(/\r?\n/).map(JSON.parse)
    .filter(record => record.details?.error?.message === "Injected Compare export failure");
  assert.equal(failures.length, 1);
  const { details, sequence } = failures[0];
  assert.equal(details.code, "svg.export-failed");
  assert.equal(details.operation, "export-svg");
  assert.equal(details.side, "right");
  assert.equal(details.sessionId, "compare:right");
  assert.equal(details.moduleName, "peer");
  assert.ok(details.documentId && details.documentRevision && details.provider && details.activityId);
  assert.match(details.error.stack, /getCompareHighlights/);
  assert.equal(details.error.cause.message, "Original snapshot cause");
  assert.ok(!jsonl.includes(source));
  const toggle = page.locator("#toggleProcessLogButton");
  if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
  const row = page.locator('#processLogList li[data-log-sequence="' + sequence + '"]');
  await row.locator("summary").click();
  assert.deepEqual(JSON.parse(await row.locator("details[open] pre").innerText()), details);
  await page.locator("#closeProcessLogButton").click();
  assert.ok(vector.equals(await exportSide()), "Retry must retain the committed view and both selections");
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ compareSide: "right", bytes: vector.length, exportFailures: failures.length, retry: "identical" }));
}, { root, chromium, executablePath: process.env.NGB_CHROME });
