import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = `
module top(input [7:0] a, input [3:0] b, input s, output [7:0] y, output z);
  BUF u0(.A(s), .Y(z));
  child u_child(.D({a[7:4],b}), .Q(y));
endmodule
module child(input [7:0] D, output [7:0] Q);
  assign Q = D + 8'd1;
endmodule
module comparison(input s, output z);
  INV u0(.A(s), .Y(z));
endmodule
`;
const single = "#schematicMount";
const compareSides = ["#leftSchematicMount", "#rightSchematicMount"];

const report = await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1.25, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const entry = new URL(url);
  entry.searchParams.set("renderer", "svg");
  entry.searchParams.set("debug", "1");
  await page.goto(entry.href);
  const waitBackend = (mount, backend) => page.waitForFunction(({ mount, backend }) => {
    const info = document.querySelector(mount).__ngbViewportInspect?.();
    return info?.backend === backend && !info.painting;
  }, { mount, backend });
  const setBackend = async value => {
    await page.locator("#rendererSelect").selectOption(value, { force: true });
  };
  const injectRendererFaults = () => page.evaluate(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    const innerHTML = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
    HTMLCanvasElement.prototype.getContext = function(type, ...options) {
      return type === "2d" ? null : getContext.call(this, type, ...options);
    };
    Object.defineProperty(Element.prototype, "innerHTML", {
      ...innerHTML,
      set(value) {
        if (!this.isConnected && String(value).trimStart().startsWith("<svg")) {
          throw new Error("Injected SVG fallback failure");
        }
        innerHTML.set.call(this, value);
      }
    });
    window.restoreRendererFaults = () => {
      HTMLCanvasElement.prototype.getContext = getContext;
      Object.defineProperty(Element.prototype, "innerHTML", innerHTML);
      delete window.restoreRendererFaults;
    };
  });
  const restoreRendererFaults = () => page.evaluate(() => window.restoreRendererFaults());
  await waitBackend(single, "svg");
  await page.locator("#fileInput").setInputFiles({
    name: "canvas_parity.v", mimeType: "text/plain", buffer: Buffer.from(source)
  });
  await page.locator(`${single} [data-node-id="cell:u0"] .node-shape`).waitFor();
  await waitBackend(single, "svg");
  const sample = await page.locator(`${single} [data-node-id="cell:u0"] .node-shape`).evaluate(element => {
    const rect = element.getBoundingClientRect();
    return { x: rect.x + rect.width * 0.4, y: rect.y + rect.height / 2, height: rect.height };
  });
  const hit = ({ x, y }) => page.evaluate(({ x, y }) =>
    document.querySelector("#schematicMount").__ngbViewportInspect().hitTest(x, y), { x, y });
  const svgHit = await hit(sample);
  assert.equal(svgHit.nodeId, "cell:u0");
  const probes = await page.locator(single).evaluate(mount => {
    const points = [];
    for (const shape of mount.querySelectorAll(".node-shape")) {
      const box = shape.getBoundingClientRect();
      for (const fraction of [0.33, 0.41, 0.50, 0.59, 0.67]) {
        points.push({ x: box.x + box.width * fraction, y: box.y + box.height / 2 });
      }
    }
    for (const marker of mount.querySelectorAll("circle[data-pin-name], [data-bus-tap-net] text")) {
      const box = marker.getBoundingClientRect();
      points.push({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
    }
    for (const wire of mount.querySelectorAll("path.wire")) {
      const ctm = wire.getScreenCTM();
      const position = wire.getPointAtLength(wire.getTotalLength() / 2).matrixTransform(ctm);
      points.push({ x: position.x, y: position.y });
    }
    const frame = mount.getBoundingClientRect();
    return [...points.slice(0, 48), { x: frame.left + 12, y: frame.top + 12 }, { x: frame.right - 12, y: frame.bottom - 12 }];
  });
  assert.equal(probes.length, 50);
  const readHits = (points) => page.locator(single).evaluate((mount, points) => points.map(({ x, y }) => {
    const hit = mount.__ngbViewportInspect().hitTest(x, y);
    if (!hit) return null;
    if (hit.kind === "wire" || hit.kind === "bus-tap") return [hit.kind, hit.netName];
    if (hit.kind === "pin") return [hit.kind, hit.nodeId, hit.pinName, hit.terminalId];
    return [hit.kind, hit.nodeId];
  }), points);
  const svgHits = await readHits(probes);
  async function clickInspectorSummaries() {
    const summaries = [];
    for (const point of probes) {
      await page.mouse.click(point.x, point.y);
      summaries.push((await page.locator("#selectionDetails").textContent()).replace(/\s+/g, " ").trim());
    }
    return summaries;
  }
  const svgSummaries = await clickInspectorSummaries();
  await page.mouse.click(sample.x, sample.y);
  await page.locator(`${single} [data-node-id="cell:u0"].is-selected`).waitFor();
  async function readSvgExport() {
    const event = page.waitForEvent("download");
    await page.locator("#exportSvgButton").evaluate(button => button.click());
    const chunks = [];
    for await (const chunk of await (await event).createReadStream()) chunks.push(chunk);
    return Buffer.concat(chunks);
  }
  const svgExportHash = async () => createHash("sha256").update(await readSvgExport()).digest("hex");
  const svgHash = await svgExportHash();
  const previousSvg = await page.locator(`${single} svg`).elementHandle();
  await injectRendererFaults();
  await setBackend("canvas");
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Injected SVG fallback failure"));
  assert.equal(await previousSvg.evaluate(svg => svg.isConnected), true);
  assert.equal(await page.locator("#rendererSelect").inputValue(), "svg");
  await page.locator(`${single} [data-node-id="cell:u0"].is-selected`).waitFor();
  await restoreRendererFaults();
  const logToggle = page.locator("#toggleProcessLogButton");
  if (await logToggle.getAttribute("aria-expanded") === "true") await logToggle.click();
  await page.locator("#fitButton").click();
  await setBackend("canvas");
  await waitBackend(single, "canvas");
  const canvasHit = await hit(sample);
  assert.ok(canvasHit, "the baseline cell location must still hit after switching backends");
  assert.equal(canvasHit.kind, svgHit.kind);
  assert.equal(canvasHit.nodeId, svgHit.nodeId);
  assert.deepEqual(await readHits(probes), svgHits);
  assert.deepEqual(await clickInspectorSummaries(), svgSummaries);
  await page.mouse.click(sample.x, sample.y);
  assert.match(await page.locator("#selectionDetails").innerText(), /u0/);
  assert.equal(await svgExportHash(), svgHash);
  const layerStats = await page.locator(single).evaluate(mount => {
    const base = mount.querySelector(".schematic-canvas-base");
    const rect = mount.getBoundingClientRect();
    return {
      count: mount.querySelectorAll("*").length, width: base.width, height: base.height,
      expectedWidth: Math.ceil(rect.width * devicePixelRatio), expectedHeight: Math.ceil(rect.height * devicePixelRatio)
    };
  });
  assert.ok(layerStats.count <= 8);
  assert.equal(layerStats.width, layerStats.expectedWidth);
  assert.equal(layerStats.height, layerStats.expectedHeight);

  const adjustGeometry = async (svg) => page.locator(single).evaluate(async (mount, svg) => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    const host = getViewportHost(mount);
    const drawing = new DOMParser().parseFromString(svg, "image/svg+xml");
    const paths = [...drawing.querySelectorAll('.edge[data-net="z"] path.wire-hit-area')];
    const probe = paths.flatMap(path => [0.25, 0.5, 0.75].map(fraction => {
      const point = path.getPointAtLength(path.getTotalLength() * fraction);
      return host.sceneToScreen(point.x, point.y);
    })).find(point => {
      const result = host.hitTest(point.x, point.y);
      return result?.kind === "wire" && result.netName === "z";
    });
    const shape = document.importNode(drawing.querySelector('[data-node-id="cell:u0"] .node-shape'), true);
    const measuringSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    measuringSvg.append(shape);
    measuringSvg.style.cssText = "position:fixed;left:-20000px;top:-20000px;visibility:hidden";
    document.body.append(measuringSvg);
    try {
      const box = shape.getBBox();
      const buffer = host.sceneToScreen(box.x + box.width * 0.4, box.y + box.height / 2);
      return { paths: paths.map(path => path.getAttribute("d")), probe, buffer, bufferY: box.y };
    } finally { measuringSvg.remove(); }
  }, svg.toString("utf8"));
  const initialGeometry = await adjustGeometry(await readSvgExport());
  assert.ok(initialGeometry.paths.length && initialGeometry.probe, "fixture wire z is present and hittable");

  await page.locator("#adjustLayoutButton").click();
  const frame = await page.locator(single).boundingBox();
  // Move away from the adjacent bus routes and clear the original hit area.
  const displacement = Math.ceil(sample.height * 1.1) + 32;
  const moved = { x: sample.x,
    y: sample.y - (sample.y - displacement > frame.y + 24 ? displacement : -displacement) };
  const originalCanvas = await page.locator(`${single} .schematic-canvas-base`).elementHandle();
  await page.mouse.move(sample.x, sample.y);
  await page.mouse.down();
  await page.mouse.move(moved.x, moved.y, { steps: 4 });
  await page.locator("#canvas.is-node-dragging").waitFor();
  assert.equal(await originalCanvas.evaluate(canvas => canvas.isConnected), true);
  await page.mouse.up();
  await page.waitForFunction(canvas => !canvas.isConnected, originalCanvas);
  await waitBackend(single, "canvas");
  const waitForBuffer = ({ x, y }) => page.waitForFunction(({ x, y }) =>
    document.querySelector("#schematicMount").__ngbViewportInspect?.().hitTest(x, y)?.nodeId === "cell:u0", { x, y });
  const movedGeometry = await adjustGeometry(await readSvgExport());
  assert.notEqual(movedGeometry.bufferY, initialGeometry.bufferY);
  await waitForBuffer(movedGeometry.buffer);
  assert.notEqual((await hit(sample))?.nodeId, "cell:u0");
  assert.ok(movedGeometry.probe, "rerouted wire z is hittable");
  assert.notDeepEqual(movedGeometry.paths, initialGeometry.paths);
  await page.keyboard.press("Alt+ArrowLeft");
  await waitForBuffer(sample);
  await waitBackend(single, "canvas");
  assert.notEqual((await hit(movedGeometry.buffer))?.nodeId, "cell:u0");
  assert.deepEqual((await adjustGeometry(await readSvgExport())).paths, initialGeometry.paths);
  await page.keyboard.press("Alt+ArrowRight");
  await waitForBuffer(movedGeometry.buffer);
  await waitBackend(single, "canvas");
  assert.notEqual((await hit(sample))?.nodeId, "cell:u0");
  const redoneGeometry = await adjustGeometry(await readSvgExport());
  assert.deepEqual(redoneGeometry.paths, movedGeometry.paths);
  assert.ok(redoneGeometry.probe);
  await page.locator("#adjustLayoutButton").click();
  await page.mouse.click(redoneGeometry.probe.x, redoneGeometry.probe.y);
  await page.waitForFunction(() => document.querySelector("#schematicMount").__ngbViewportInspect?.().selection?.netName === "z");
  await page.mouse.click(redoneGeometry.buffer.x, redoneGeometry.buffer.y);

  const retainedCanvas = await page.locator(`${single} .schematic-canvas-base`).elementHandle();
  await page.locator("#adjustLayoutButton").click();
  await injectRendererFaults();
  try {
    await page.mouse.move(redoneGeometry.buffer.x, redoneGeometry.buffer.y);
    await page.mouse.down();
    await page.mouse.move(initialGeometry.buffer.x, initialGeometry.buffer.y, { steps: 4 });
    await page.locator("#canvas.is-node-dragging").waitFor();
    await page.mouse.up();
    await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Could not move node: Injected SVG fallback failure"));
    assert.equal(await retainedCanvas.evaluate(canvas => canvas.isConnected), true);
    await waitBackend(single, "canvas");
  } finally { await restoreRendererFaults(); }
  await page.locator("#adjustLayoutButton").click();
  const retainedGeometry = await adjustGeometry(await readSvgExport());
  assert.equal(retainedGeometry.bufferY, redoneGeometry.bufferY);
  assert.deepEqual(retainedGeometry.paths, redoneGeometry.paths);
  await waitForBuffer(retainedGeometry.buffer);

  await page.locator(`${single} .schematic-canvas-base`).evaluate(canvas => {
    canvas.dispatchEvent(new Event("contextlost", { cancelable: true }));
  });
  await waitBackend(single, "svg");
  await page.locator(`${single} [data-node-id="cell:u0"].is-selected`).waitFor();
  if (await logToggle.getAttribute("aria-expanded") !== "true") await logToggle.click();
  const warningRows = page.locator("#processLogList li").filter({ hasText: "Canvas unavailable; switching to SVG" });
  assert.equal(await warningRows.count(), 3);
  const row = warningRows.last();
  await row.locator("summary").click();
  const fallback = JSON.parse(await row.locator("details[open] pre").innerText());
  assert.equal(fallback.operation, "render.canvas");
  assert.equal(fallback.code, "render.canvas-context-lost");
  assert.equal(fallback.fallbackBackend, "svg");
  assert.equal(fallback.moduleName, "top");
  assert.equal(fallback.unitId, "top");
  assert.equal(fallback.sessionId, "single:primary");
  assert.ok(fallback.documentId && Number.isInteger(fallback.documentRevision));
  assert.ok(fallback.requestId && fallback.provider && fallback.jobId);
  assert.ok(fallback.error.stack);
  async function readLog() {
    const log = page.waitForEvent("download");
    await page.locator("#exportProcessLogButton").click();
    let contents = "";
    for await (const chunk of await (await log).createReadStream()) contents += chunk.toString("utf8");
    assert.ok(!contents.includes(source));
    return contents.trim().split("\n").map(JSON.parse);
  }
  const entries = await readLog();
  const recorded = entries.findLast(entry => entry.details?.code === fallback.code);
  assert.deepEqual(recorded.details, fallback);
  const failed = entries.filter(entry => entry.details?.code === "render.backend-select-failed");
  assert.equal(failed.length, 1);
  assert.match(failed[0].details.error.stack, /Injected SVG fallback failure/);
  assert.equal(entries.filter(entry => entry.details?.code === "render.mount-failed").length, 0);
  const adjustFailed = entries.filter(entry => entry.details?.code === "adjust.move-failed");
  assert.equal(adjustFailed.length, 1);
  assert.equal(adjustFailed[0].details.operation, "adjust.move");
  assert.equal(adjustFailed[0].details.recovery, "retained-previous-view");
  assert.equal(adjustFailed[0].details.outcome, "retained-workspace");
  assert.match(adjustFailed[0].details.error.stack, /Injected SVG fallback failure/);
  await page.locator("#toggleProcessLogButton").click();
  await page.locator("#compareButton").click();
  await page.locator("#leftModuleSelect").selectOption("top");
  await page.locator("#rightModuleSelect").selectOption("comparison");
  await page.locator("#applyCompareButton").click();
  async function checkDualSplit(orientation) {
    await page.locator("#compareLayoutSelect").selectOption(orientation);
    await page.locator(`#compareMount.is-${orientation}`).waitFor();
    await Promise.all(compareSides.map(mount => waitBackend(mount, "canvas")));
    const [left, right] = await Promise.all(compareSides.map(mount => page.locator(mount).boundingBox()));
    assert.ok(left && right);
    if (orientation === "vertical") assert.ok(left.y < right.y && Math.abs(left.x - right.x) < 2);
    else assert.ok(left.x < right.x && Math.abs(left.y - right.y) < 2);
  }
  await checkDualSplit("horizontal");
  await checkDualSplit("vertical");
  await checkDualSplit("horizontal");
  await page.locator("#syncCompareInput").check();
  const readLeftViewport = () => page.evaluate(async () => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    return getViewportHost(document.querySelector("#leftSchematicMount")).getTransform();
  });
  const waitForSyncedViewport = (previous, zoom) => page.waitForFunction(async ({ previous, zoom, mounts }) => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    const [left, right] = mounts.map(selector => getViewportHost(document.querySelector(selector)).getTransform());
    const synchronized = left.x === right.x && left.y === right.y && left.scale === right.scale;
    return synchronized && (zoom ? left.scale > previous.scale :
      left.scale === previous.scale && left.x > previous.x && left.y > previous.y);
  }, { previous, zoom, mounts: compareSides });
  const dualFrame = await page.locator(compareSides[0]).boundingBox();
  const beforeDualZoom = await readLeftViewport();
  await page.mouse.move(dualFrame.x + dualFrame.width / 2, dualFrame.y + dualFrame.height / 2);
  await page.mouse.wheel(0, -180);
  await waitForSyncedViewport(beforeDualZoom, true);
  const panStart = await page.locator(compareSides[0]).evaluate(mount => {
    const frame = mount.getBoundingClientRect();
    const { hitTest } = mount.__ngbViewportInspect();
    return [12, frame.width - 80].flatMap(x => [12, frame.height - 70]
      .map(y => ({ x: frame.left + x, y: frame.top + y }))).find(point => !hitTest(point.x, point.y));
  });
  assert.ok(panStart, "a blank point is available for panning");
  const beforeDualPan = await readLeftViewport();
  await page.mouse.move(panStart.x, panStart.y);
  await page.mouse.down();
  await page.mouse.move(panStart.x + 40, panStart.y + 24, { steps: 4 });
  await page.mouse.up();
  await waitForSyncedViewport(beforeDualPan, false);
  await checkDualSplit("vertical");
  const retainedLeft = await page.locator("#leftSchematicMount .schematic-canvas-base").elementHandle();
  await page.locator("#rightSchematicMount .schematic-canvas-base").evaluate(canvas =>
    canvas.dispatchEvent(new Event("contextlost", { cancelable: true })));
  await waitBackend("#rightSchematicMount", "svg");
  assert.equal(await retainedLeft.evaluate(canvas => canvas.isConnected), true);
  await page.locator("#syncCompareInput").check();
  const rightContent = page.locator("#rightSchematicMount .schematic-content");
  const before = await rightContent.getAttribute("transform");
  const leftFrame = await page.locator("#leftSchematicMount").boundingBox();
  await page.mouse.move(leftFrame.x + leftFrame.width / 2, leftFrame.y + leftFrame.height / 2);
  await page.mouse.wheel(0, -180);
  await page.waitForFunction(before =>
    document.querySelector("#rightSchematicMount .schematic-content")?.getAttribute("transform") !== before, before);
  await waitBackend("#leftSchematicMount", "canvas");
  if (await logToggle.getAttribute("aria-expanded") !== "true") await logToggle.click();
  assert.equal(await warningRows.count(), 4);
  await row.locator("summary").click();
  const compareLoss = JSON.parse(await row.locator("details[open] pre").innerText());
  assert.equal(compareLoss.code, "render.canvas-context-lost");
  assert.equal(compareLoss.view, "compare");
  assert.equal(compareLoss.side, "right");
  assert.equal(compareLoss.sessionId, "compare:right");
  assert.equal(compareLoss.unitId, "comparison");
  assert.ok(compareLoss.documentId && Number.isInteger(compareLoss.documentRevision));
  assert.ok(compareLoss.requestId && compareLoss.jobId && compareLoss.provider && compareLoss.error.stack);
  assert.deepEqual((await readLog()).findLast(entry => entry.details?.code === compareLoss.code).details, compareLoss);
  assert.deepEqual(errors, []);
  return { svgExportSha256: svgHash, layers: layerStats, selection: canvasHit.nodeId,
    matchingHits: probes.length, fallback: fallback.code, fallbackFailureRetainsSvg: true,
    adjustUndoRedo: true, adjustedWireHit: true, adjustFailureRetainsGraph: true,
    dualComparePanZoom: true, dualCompareSplit: true, mixedCompareZoom: true };
}, { root, chromium, executablePath: process.env.NGB_CHROME });

console.log(JSON.stringify(report));
