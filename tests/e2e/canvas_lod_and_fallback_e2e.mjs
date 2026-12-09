import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const mount = "#schematicMount";
const source = [
  "module top(input a, input b, output y, output other); AND2 u_gate(.A(a),.B(b),.Y(y)); replacement u_branch(.p(b),.q(other)); endmodule",
  "module replacement(input p, output q); BUF u_buffer(.A(p),.Y(q)); endmodule"
].join("\n");

async function load(page, url, backend) {
  const entry = new URL(url);
  entry.searchParams.set("renderer", backend);
  await page.goto(entry.href);
  await page.locator("#fileInput").setInputFiles({ name: "canvas_lod.v", mimeType: "text/plain", buffer: Buffer.from(source) });
  await page.waitForFunction(() => document.getElementById("workspaceTitle").textContent.includes("top"));
  if (backend === "canvas") await page.locator(`${mount} .schematic-a11y-proxy[aria-label="top schematic"]`).waitFor();
  else await page.locator(`${mount} [data-node-id="cell:u_gate"]`).waitFor();
  await waitForBackend(page, backend);
}

function waitForBackend(page, backend) {
  return page.waitForFunction(({ mount, backend }) => {
    const info = document.querySelector(mount)?.__ngbViewportInspect?.();
    return info?.backend === backend && !info.painting;
  }, { mount, backend });
}

async function setScale(page, scale, detail) {
  await page.evaluate(async ({ mount, scale }) => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    const host = getViewportHost(document.querySelector(mount));
    const origin = host.sceneToScreen(0, 0), unit = host.sceneToScreen(1, 0);
    window.canvasText = [];
    host.setTransform({ x: 0, y: 0, scale: host.getTransform().scale * scale / (unit.x - origin.x) });
  }, { mount, scale });
  await page.waitForFunction(({ mount, detail }) => {
    const info = document.querySelector(mount).__ngbViewportInspect();
    return !info.painting && info.detail === detail;
  }, { mount, detail });
  return page.evaluate(() => window.canvasText);
}

const report = await runBrowserTest(async ({ browser, url }) => {
  const dprMatrix = [];
  for (const deviceScaleFactor of [1, 1.25, 1.5, 2]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => {
      window.canvasText = [];
      const prototype = CanvasRenderingContext2D.prototype;
      const fillText = prototype.fillText;
      prototype.fillText = function (text, ...coordinates) {
        if (window.canvasText.length < 200) window.canvasText.push(String(text));
        return fillText.call(this, text, ...coordinates);
      };
    });
    await load(page, url, "canvas");
    const layers = await page.locator(mount).evaluate(element => {
      const rect = element.getBoundingClientRect();
      return { nestedNodes: element.querySelectorAll("*").length, dpr: devicePixelRatio,
        actual: [...element.querySelectorAll("canvas")].map(canvas => [canvas.width, canvas.height]),
        required: [Math.ceil(rect.width * devicePixelRatio), Math.ceil(rect.height * devicePixelRatio)] };
    });
    assert.equal(layers.dpr, deviceScaleFactor);
    assert.equal(layers.actual.length, 3);
    assert.ok(layers.nestedNodes <= 8);
    assert.ok(layers.required.every(size => size > 0 && size <= 16384));
    assert.ok(layers.actual.every(([width, height]) => width === layers.required[0] && height === layers.required[1]));
    dprMatrix.push({ dpr: layers.dpr, size: layers.required });

    if (deviceScaleFactor === 1.25) {
      const overview = await setScale(page, 0.15, "overview");
      const middle = await setScale(page, 0.45, "middle");
      const full = await setScale(page, 1, "full");
      assert.deepEqual(overview, []);
      assert.ok(middle.length > 0 && full.length > middle.length, "full detail must restore secondary labels");
      if (!await page.locator("#navigatorPanel").isVisible()) await page.locator("#toggleNavigatorButton").click();
      await page.locator('[data-nav-tab="hierarchy"]').click();
      if (!await page.locator("#moduleHierarchyMenu").evaluate(element => element.open)) {
        await page.locator("#moduleHierarchySummary").click();
      }
      await page.evaluate(async mount => {
        const element = document.querySelector(mount);
        const { left, top, width, height } = element.getBoundingClientRect();
        window.oldCanvasLayers = [...element.querySelectorAll("canvas")];
        for (let index = 0; index < 10; index++) {
          element.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true,
            clientX: left + width / 2, clientY: top + height / 2 }));
        }
        await new Promise(resolve => requestAnimationFrame(resolve));
        document.querySelector('[data-module-hierarchy-name="replacement"]').click();
      }, mount);
      await page.locator(`${mount} .schematic-a11y-proxy[aria-label="replacement schematic"]`).waitFor();
      await waitForBackend(page, "canvas");
      assert.equal(await page.evaluate(() => window.oldCanvasLayers.every(layer => !layer.isConnected && layer.width === 0 && layer.height === 0)), true);
      for (let reload = 0; reload < 5; reload += 1) {
        await page.locator(mount).evaluate(element => { window.oldCanvasLayers = [...element.querySelectorAll("canvas")]; });
        await page.locator("#fileInput").setInputFiles({
          name: `canvas_reload_${reload}.v`, mimeType: "text/plain", buffer: Buffer.from(source)
        });
        await page.waitForFunction(() => window.oldCanvasLayers.every(layer =>
          !layer.isConnected && layer.width === 0 && layer.height === 0));
        await waitForBackend(page, "canvas");
        assert.equal(await page.locator(`${mount} canvas`).count(), 3);
      }
    }
    assert.deepEqual(errors, []);
    await page.close();
  }

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await load(page, url, "svg");
  await page.locator(`${mount} [data-node-id="cell:u_gate"] .node-shape`).click();
  await page.evaluate(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (kind, ...options) {
      if (kind === "2d" && this.classList.contains("schematic-canvas-base")) return null;
      return original.call(this, kind, ...options);
    };
  });
  await page.locator("#rendererSelect").selectOption("canvas", { force: true });
  await page.locator("#statusBar").filter({ hasText: "Renderer preference: canvas" }).waitFor();
  await waitForBackend(page, "svg");
  await page.locator(`${mount} [data-node-id="cell:u_gate"].is-selected`).waitFor();
  assert.equal(await page.locator(`${mount} canvas`).count(), 0);
  await page.locator("#toggleProcessLogButton").click();
  const warning = page.locator("#processLogList li").filter({ hasText: "Canvas unavailable; switching to SVG" });
  assert.equal(await warning.count(), 1);
  await warning.locator("summary").click();
  const failure = JSON.parse(await warning.locator("pre").innerText());
  assert.equal(failure.operation, "render.canvas");
  assert.equal(failure.code, "render.canvas-context-lost");
  assert.equal(failure.fallbackBackend, "svg");
  assert.ok(failure.error.stack);
  assert.deepEqual(errors, []);
  await page.close();
  return { dprMatrix, releasedReloads: 5, missingContext: failure.code };
}, { root, chromium, executablePath: process.env.NGB_CHROME });

console.log(JSON.stringify(report));
