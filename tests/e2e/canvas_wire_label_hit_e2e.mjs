import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = await readFile(new URL("../fixtures/multibit/04_concat_replicate.v", import.meta.url), "utf8");
const carrier = "a[7:0]";

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 2200, height: 1100 }, deviceScaleFactor: 1.25, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const entry = new URL(url);
  entry.searchParams.set("renderer", "svg");
  await page.goto(entry.href);
  await page.locator("#fileInput").setInputFiles({ name: "label.v", mimeType: "text/plain",
    buffer: Buffer.from(source + "\n" + source.replace("module top", "module peer")) });
  await page.locator("#schematicMount .bus-adapter").first().waitFor();
  for (const id of ["schematicMount", "rightSchematicMount"]) {
    if (id === "rightSchematicMount") {
      await page.locator("#rendererSelect").selectOption("svg", { force: true });
      await page.locator("#schematicMount .bus-adapter").first().waitFor();
      await page.locator("#compareButton").click();
      await page.locator("#statusBar").filter({ hasText: "Compare ready" }).waitFor();
    }
    const mount = page.locator("#" + id);
    await page.locator("#fitButton").click();
    const text = mount.locator('.wire-label[data-wire-hit-net="a[7:0]"]');
    await text.waitFor();
    const probe = await text.evaluate((label, id) => {
      const mount = document.getElementById(id);
      const matrix = label.getScreenCTM(), box = label.getBBox();
      const areas = [...mount.querySelectorAll(".wire-hit-area")];
      // The old segment-only hit test must miss this point even with tolerance.
      for (const fx of [0.5, 0.25, 0.75]) for (const fy of [0.5, 0.3, 0.7]) {
        const scene = new DOMPoint(box.x + box.width * fx, box.y + box.height * fy);
        const { x, y } = scene.matrixTransform(matrix);
        if (document.elementFromPoint(x, y) !== label || areas.some(path => path.isPointInStroke(scene))) continue;
        const hit = mount.__ngbViewportInspect().hitTest(x, y);
        return { x, y, scene: { x: scene.x, y: scene.y }, edgeId: hit.edgeId, netName: hit.netName, label: label.textContent };
      }
    }, id);
    assert.ok(probe, id + " needs a visible carrier label away from the wire");
    assert.equal(probe.netName, carrier);
    assert.ok(probe.edgeId);
    await page.mouse.click(probe.x, probe.y);
    const selected = page.locator("#inspectorPanel [data-selection-label]").filter({ hasText: /^a\[7:0\]$/ });
    await selected.waitFor();
    const identity = await page.locator("#inspectorPanel [data-inspector-summary]").getAttribute("data-selection-identity");
    assert.ok(identity);
    await mount.locator(".bus-adapter-hit").first().click({ position: { x: 2, y: 2 } });
    await selected.waitFor({ state: "hidden" });
    await page.locator("#rendererSelect").selectOption("canvas", { force: true });
    await waitDetail(page, id, "full");
    const hit = await mount.evaluate((mount, { x, y }) => mount.__ngbViewportInspect().hitTest(x, y), probe);
    assert.equal(hit?.netName, carrier, id);
    assert.equal(hit.edgeId, probe.edgeId, id);
    await page.mouse.click(probe.x, probe.y);
    await selected.waitFor();
    assert.equal(await page.locator("#inspectorPanel [data-inspector-summary]").getAttribute("data-selection-identity"), identity);
    if (id === "schematicMount") await checkDetailAndFailure(page, mount, probe);
  }
  assert.deepEqual(errors, []);
  await page.close();
}, { root, chromium, executablePath: process.env.NGB_CHROME });

function waitDetail(page, id, detail) {
  return page.waitForFunction(({ id, detail }) => {
    const view = document.getElementById(id).__ngbViewportInspect?.();
    return view?.backend === "canvas" && view.detail === detail && !view.painting;
  }, { id, detail });
}

async function checkDetailAndFailure(page, mount, probe) {
  await mount.evaluate(async (mount, label) => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    const host = getViewportHost(mount);
    const original = host.getTransform(), a = host.sceneToScreen(0, 0), b = host.sceneToScreen(100, 0);
    const scale = (b.x - a.x) / 100;
    window.setLabelDetail = value => host.setTransform(value ? { ...original, scale: original.scale * value / scale } : original);
    window.probeLabel = ({ x, y }) => {
      const target = host.sceneToScreen(x, y);
      return host.hitTest(target.x, target.y);
    };
    const measure = CanvasRenderingContext2D.prototype.measureText;
    window.labelMeasurements = 0;
    CanvasRenderingContext2D.prototype.measureText = function(text) {
      if (text === label) {
        window.labelMeasurements++;
        if (window.failLabel) throw new Error("Injected wire label measurement failure", { cause: new Error("Missing font") });
      }
      return measure.call(this, text);
    };
    window.restoreMeasure = () => { CanvasRenderingContext2D.prototype.measureText = measure; };
  }, probe.label);
  for (const [scale, detail] of [[0.45, "middle"], [0.15, "overview"], [null, "full"]]) {
    await page.evaluate(value => window.setLabelDetail(value), scale);
    await waitDetail(page, "schematicMount", detail);
    const measured = await page.evaluate(scene => {
      const before = window.labelMeasurements;
      window.probeLabel(scene);
      return window.labelMeasurements - before;
    }, probe.scene);
    assert.equal(measured, detail === "full" ? 1 : 0, "hidden labels must not participate in hits");
  }
  const hits = await page.evaluate(scene => {
    window.failLabel = true;
    try { return [window.probeLabel(scene), window.probeLabel(scene)]; }
    finally { window.restoreMeasure(); }
  }, probe.scene);
  assert.deepEqual(hits, [null, null]);
  assert.equal((await page.evaluate(scene => window.probeLabel(scene), probe.scene)).netName, carrier);
  const log = page.locator("#toggleProcessLogButton");
  if (await log.getAttribute("aria-expanded") !== "true") await log.click();
  const download = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const entries = (await readFile(await (await download).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  const warnings = entries.filter(row => row.details?.code === "render.canvas-primitive-degraded");
  assert.equal(warnings.length, 1);
  const { details, sequence } = warnings[0];
  assert.equal(details.operation, "render.canvas");
  assert.equal(details.primitiveType, "wire-label");
  assert.equal(details.moduleName, "top");
  assert.equal(details.recovery, "wire-hit-retained");
  assert.equal(details.view, "single");
  assert.ok(details.documentId && details.documentRevision != null && details.sessionId);
  assert.equal(details.fallbackBackend, undefined);
  assert.ok(details.itemId && details.provider);
  assert.match(details.error.stack, /Injected wire label measurement failure/);
  assert.equal(details.error.cause.message, "Missing font");
  const row = page.locator('#processLogList li[data-log-sequence="' + sequence + '"]');
  await row.locator("summary").click();
  assert.deepEqual(JSON.parse(await row.locator("details[open] pre").innerText()), details);
  await log.click();
}

console.log("Wire labels match SVG in Single and Compare, follow detail levels, and retain scoped diagnostics.");
