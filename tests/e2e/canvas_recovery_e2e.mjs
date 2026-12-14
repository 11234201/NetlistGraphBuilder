import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = `module recovery(input a, input b, output z, output w);
  wire p; BUF g1(.A(a),.Y(p)); AND2 g2(.A(p),.B(b),.Y(z)); INV g3(.A(a),.Y(w));
endmodule`;

const report = await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const entry = new URL(url);
  entry.searchParams.set("renderer", "canvas");
  await page.goto(entry.href);
  const mount = page.locator("#schematicMount");
  const renderer = page.locator("#rendererSelect");
  const backend = name => page.waitForFunction(name => {
    const target = document.querySelector("#schematicMount");
    const info = target.__ngbViewportInspect?.();
    return target.dataset.renderBackend === name && info?.backend === name && !info.painting;
  }, name);
  const camera = () => mount.evaluate(async target => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    const { x, y, scale } = getViewportHost(target).getTransform();
    return [x, y, scale];
  });
  const loseContext = () => mount.locator(".schematic-canvas-base").evaluate(canvas =>
    canvas.dispatchEvent(new Event("contextlost", { cancelable: true })));
  async function checkRecovery() {
    const before = await camera();
    await loseContext();
    await backend("svg");
    const after = await camera();
    assert.ok(after.every((value, i) => Math.abs(value - before[i]) < 1e-6));
    assert.equal(await renderer.inputValue(), "canvas");
    await mount.locator('[data-node-id="cell:g1"].is-selected').waitFor();
    await page.locator("#fitButton").click();
    await mount.locator('[data-node-id="cell:g2"] .node-shape').click();
    await mount.locator('[data-node-id="cell:g2"].is-selected').waitFor();
    await mount.locator('[data-node-id="cell:g1"] .node-shape').click();
  }
  async function selectCell() {
    const point = await mount.evaluate(element => {
      const { hitTest } = element.__ngbViewportInspect();
      const rect = element.getBoundingClientRect();
      for (let y = rect.top + 10; y < rect.bottom; y += 12) {
        for (let x = rect.left + 10; x < rect.right; x += 12) {
          if (hitTest(x, y)?.nodeId === "cell:g1") return { x, y };
        }
      }
    });
    assert.ok(point, "committed Canvas exposes g1");
    await page.mouse.click(point.x, point.y);
    await page.waitForFunction(() => document.querySelector("#schematicMount").__ngbViewportInspect()
      .selection?.nodeIds.includes("cell:g1"));
  }

  // Do not change the renderer between import, Focused and Show Path. Each
  // replacement must identify its own mount even with a Fit-only camera.
  await backend("canvas");
  const old = await mount.locator(".schematic-canvas-base").elementHandle();
  await page.locator("#fileInput").setInputFiles({
    name: "recovery.v", mimeType: "text/plain", buffer: Buffer.from(source)
  });
  await mount.locator('[aria-label="recovery schematic"]').waitFor();
  await backend("canvas");
  await old.evaluate(canvas => canvas.dispatchEvent(new Event("contextlost")));
  await selectCell();
  await page.mouse.wheel(0, -120);
  await page.waitForFunction(async () => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    return getViewportHost(document.querySelector("#schematicMount")).getTransform().scale > 1 &&
      !document.querySelector("#canvas").classList.contains("is-view-interacting");
  });
  await checkRecovery();

  await page.locator("#setFocusedRootButton").click();
  await page.locator("#focusedViewButton.is-active").waitFor();
  await backend("canvas");
  await selectCell();
  await checkRecovery();
  await page.locator("#showPathButton").click();
  await page.locator("#pathFind").fill("output:z");
  await page.locator("#pathCandidates .path-row").filter({ hasText: /z · output/ })
    .locator('[data-path-action="ends"]').click();
  await page.locator('#pathPanel [data-path-action="apply"]').click();
  const dialog = page.locator("#pathReportDialog");
  await dialog.waitFor();
  const summary = dialog.locator(".path-report-summary");
  const text = await summary.innerText();
  assert.match(text, /^complete/i);
  await dialog.locator('[data-path-action="close-report"]').click();
  await backend("canvas");
  await selectCell();
  await checkRecovery();
  await page.locator("#showPathButton").click();
  assert.equal(await summary.innerText(), text);
  await dialog.locator('[data-path-action="close-report"]').click();

  // The committed Canvas can fail after a successful first paint. If even the
  // SVG fallback fails, the same preference must be retryable on this graph.
  await renderer.selectOption("canvas", { force: true });
  await backend("canvas");
  await mount.evaluate(element => {
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
    Object.defineProperty(Element.prototype, "innerHTML", { ...descriptor, set(value) {
      if (!this.isConnected && String(value).trimStart().startsWith("<svg")) {
        Object.defineProperty(Element.prototype, "innerHTML", descriptor);
        throw new Error("Injected recovery SVG failure", { cause: new Error("Cannot replace drawing") });
      }
      descriptor.set.call(this, value);
    } });
    const original = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function(...args) {
      if (this.canvas.classList.contains("schematic-canvas-base") && element.contains(this.canvas)) {
        CanvasRenderingContext2D.prototype.drawImage = original;
        throw new Error("Injected repaint failure", { cause: new Error("Cannot draw buffer") });
      }
      return original.apply(this, args);
    };
  });
  const broken = await mount.locator(".schematic-canvas-base").elementHandle();
  await page.locator("#fitButton").click();
  // The asynchronous error opens the log. Clicking its toggle while the
  // repaint is in flight can close it again before the row is checked.
  const rows = page.locator("#processLogList li");
  await rows.filter({ hasText: "SVG fallback could not be mounted" }).waitFor();
  assert.equal(await broken.evaluate(canvas => canvas.isConnected), true);
  await renderer.selectOption("canvas", { force: true });
  await page.waitForFunction(canvas => !canvas.isConnected, broken);
  await backend("canvas");
  await selectCell();

  const failures = rows.filter({ hasText: /Canvas unavailable|SVG fallback could not be mounted/ });
  assert.equal(await failures.count(), 5);
  const diagnostics = [];
  for (const row of await failures.all()) {
    await row.locator("summary").click();
    const detail = JSON.parse(await row.locator("details[open] pre").innerText());
    assert.equal(detail.operation, "render.canvas");
    assert.equal(detail.fallbackBackend, "svg");
    assert.equal(detail.moduleName, "recovery");
    assert.equal(detail.unitId, "recovery");
    assert.equal(detail.view, "single");
    assert.equal(detail.sessionId, "single:primary");
    assert.ok(detail.documentId && Number.isInteger(detail.documentRevision));
    assert.ok(detail.provider && detail.error.stack);
    diagnostics.push(detail);
  }
  const losses = diagnostics.filter(item => item.code === "render.canvas-context-lost");
  assert.deepEqual(losses.map(item => item.viewMode), ["whole", "focused", "focused"]);
  assert.equal(new Set(losses.map(item => item.requestId)).size, 3);
  assert.ok(losses.every(item => item.jobId && item.requestId));
  const paint = diagnostics.find(item => item.code === "render.canvas-paint-failed");
  const failed = diagnostics.find(item => item.code === "render.canvas-fallback-failed");
  assert.match(paint.error.stack, /Injected repaint failure/);
  assert.equal(paint.error.cause.message, "Cannot draw buffer");
  assert.match(failed.error.stack, /Injected recovery SVG failure/);
  assert.equal(failed.error.cause.message, "Cannot replace drawing");
  assert.equal(failed.recovery, "renderer-unavailable");
  const download = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const entries = (await readFile(await (await download).path(), "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(entries.filter(entry => entry.details?.operation === "render.canvas").map(entry => entry.details), diagnostics);
  assert.deepEqual(errors, []);
  await page.close();
  return { recovered: losses.length, repaint: paint.code, failed: failed.code, retried: true };
}, { root, chromium, executablePath: process.env.NGB_CHROME });
console.log(JSON.stringify(report));
