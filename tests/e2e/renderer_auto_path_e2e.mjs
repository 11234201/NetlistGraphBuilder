import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { runBrowserTest } from "./browser_test_session.mjs";
import { autoChoices, expectedProductPolicy, searchResult, showOutputPath } from "./renderer_auto_cases.mjs";
import { canvasMountSample, installCanvasBaselineObserver, measureWorkspaceMount } from "./canvas_baseline_observer.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const candidate = process.env.NGB_AUTO_POLICY;
const policy = candidate || expectedProductPolicy;
const name = "dp_020_mapped.v";
const text = await readFile(root + "/tests/fixtures/mapped/datapath/" + name, "utf8");

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error));
  const probeError = await installCanvasBaselineObserver(page, candidate);
  await page.goto(url);
  await page.locator("#schematicMount > :is(svg,.schematic-canvas-host)").waitFor();

  function check(sample, mode, path) {
    const expected = autoChoices(sample)[policy];
    assert.equal(sample.preference, "auto");
    assert.equal(sample.provider, DEFAULT_LAYOUT_PROVIDER_ID);
    assert.equal(sample.viewMode, mode);
    assert.equal(sample.path, path);
    assert.equal(sample.backend, expected);
    assert.equal(sample.mountedBackend, expected);
    if (expected === "canvas") assert.ok(sample.domElements <= 8);
    console.log(JSON.stringify({ policy, ...sample }));
  }
  const wholePath = await measureWorkspaceMount(page, { name, text, path: true });
  check(wholePath, "whole", true);
  // Buses and Focused boundaries change the report's projected counts. Audit
  // the source membership and per-endpoint distances before that projection.
  const logicalPath = () => page.evaluate(() => {
    const { path } = window.__canvasBaseline.readGraph();
    return {
      status: path.status, startCount: path.startCount, endCount: path.endCount,
      nodeIds: [...(path.logicalNodeIds ?? path.nodeIds)].sort(),
      edgeIds: [...(path.logicalEdgeIds ?? path.edgeIds)].sort(),
      starts: path.starts, ends: path.ends, levels: [...path.levels]
    };
  });
  const logical = await logicalPath();
  assert.equal(logical.startCount, 325);
  assert.equal(logical.endCount, 64);
  assert.match(wholePath.pathReport, /1730 nodes.*4741 wires/);
  assert.ok(wholePath.nodeCount > 1500 && wholePath.nodeCount <= 2000);
  assert.ok(wholePath.wireSegments > 12000 && wholePath.wireSegments <= 15000);

  async function clearPath() {
    if (!await page.locator("#pathPanel").isVisible()) await page.locator("#showPathButton").click();
    const dialog = page.locator("#pathReportDialog");
    if (await dialog.isVisible()) await dialog.locator('[data-path-action="edit-query"]').click();
    await page.locator('#pathPanel [data-path-action="clear"]').click();
    await page.locator("#pathPanel[data-enabled]").waitFor({ state: "detached", timeout: 90000 });
  }
  await clearPath();
  // Applying from the index commits Whole as the session mode. Clearing
  // therefore lays out the full module rather than the original placeholder.
  check(await canvasMountSample(page), "whole", false);

  for (const [index, net] of ["clk", "rst_n"].entries()) {
    const row = await searchResult(page, net, /^net$/i);
    await row.locator("[data-search-actions]").click();
    await row.locator("[data-search-add-index]").click();
    await page.waitForFunction(count => {
      const probe = window.__canvasBaseline;
      return probe.viewMode === "focused" && probe.roots.length === count && probe.completed >= probe.started;
    }, index + 1, { timeout: 90000 });
    check(await canvasMountSample(page), "focused", false);
  }
  const report = await showOutputPath(page);
  const local = await canvasMountSample(page);
  local.pathReport = report;
  check(local, "focused", true);
  assert.deepEqual(local.query, wholePath.query);
  assert.deepEqual(await logicalPath(), logical);
  assert.equal(local.truncated, true);
  assert.ok(local.nodeCount < wholePath.nodeCount);
  await clearPath();
  check(await canvasMountSample(page), "focused", false);
  assert.ifError(probeError());
  assert.deepEqual(errors, []);
}, { root, chromium, executablePath: process.env.NGB_CHROME });
