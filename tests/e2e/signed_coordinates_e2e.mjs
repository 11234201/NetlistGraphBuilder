import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { sanitizeLogDetails } from "../../src/foundation/log_details.js";
import { createViewportProjection } from "../../src/foundation/viewport.js";
import { computeBoundsWithRoutes, computeSafeLayoutExtent } from "../../src/layout/nodeGeometry.js";
import { runBrowserTest, createOfflineReleaseTestServer } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = await readFile(`${root}/tests/fixtures/signed_world/free_canvas.v`, "utf8");
// gate can run before the signed cutover. The other sections require S2/S3/S4;
// session is independently runnable at S3. persistence includes that section
// plus signed Golden restoration and S5's new-design/legacy-padding distinction.
const sections = (process.env.NGB_SIGNED_SECTIONS || "gate,editing,persistence,compare,dpr").split(",");
const dprs = (process.env.NGB_SIGNED_DPRS || "1,1.25,1.5,2").split(",").map(Number);
assert.ok(sections.length && sections.every(value => ["gate", "editing", "session", "persistence", "compare", "dpr"].includes(value)), "Unknown signed section");
assert.ok(dprs.length && dprs.every(value => [1, 1.25, 1.5, 2].includes(value)), "Unsupported test DPR");
const artifacts = resolve(process.env.NGB_SIGNED_ARTIFACTS || `${root}/dc_runs/signed_coordinates_${Date.now()}`);
await mkdir(artifacts, { recursive: true });
const mounts = { single: "#schematicMount", A: "#leftSchematicMount", B: "#rightSchematicMount" };
const report = { status: "running", browser: null, providers: [], sections: [], sourceSha256: sha(source), artifacts };
let lastPage;
let logExportSequence = 0;

try {
  await runBrowserTest(async ({ browser, url }) => {
    report.browser = await browser.version();
    for (const section of sections) {
      const started = Date.now();
      const result = section === "dpr" ? await checkDprs(browser, url) : await withPage(browser, url,
        section !== "gate", 1, async harness => {
          lastPage = harness.page;
          await harness.load();
          return ({ gate: checkGate, editing: checkEditing, session: checkSessionRecovery, persistence: checkPersistence, compare: checkCompare })[section](harness, url);
        });
      report.sections.push({ section, status: "passed", durationMs: Date.now() - started, result });
      await writeReport();
      console.log(JSON.stringify(report.sections.at(-1)));
    }
  }, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });
  report.status = "passed";
} catch (error) {
  report.status = "failed";
  report.failure = sanitizeLogDetails({ error, operation: "test.signed-coordinates", section: sections[report.sections.length] });
  await lastPage?.screenshot({ path: `${artifacts}/failure.png`, timeout: 5000 }).catch(() => {});
  process.exitCode = 1;
} finally {
  await writeReport();
  console.log(JSON.stringify({ status: report.status, artifacts, failure: report.failure }));
}

async function writeReport() { await writeFile(`${artifacts}/report.json`, JSON.stringify(report, null, 2)); }
function sha(value) { return createHash("sha256").update(value).digest("hex"); }
function file(name, value) { return { name, mimeType: "text/plain", buffer: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)) }; }
function node(golden, id) {
  const value = golden.nodes.find(item => item.id === id);
  assert.ok(value, `Missing fixture node ${id}`);
  return value;
}
function centre(value) { return { x: value.x + value.width / 2, y: value.y + value.height / 2 }; }
function close(left, right, tolerance, message) { assert.ok(Math.abs(left - right) <= tolerance, `${message}: ${left} vs ${right}`); }
function samePoint(left, right, tolerance = 1, message = "Screen anchor drift") {
  const distance = Math.hypot(left.x - right.x, left.y - right.y);
  assert.ok(distance <= tolerance, `${message}: ${distance} CSS px (${JSON.stringify(left)} vs ${JSON.stringify(right)})`);
}
function stableCamera(before, after, message = "Reframe") {
  try {
    samePoint(before.points[0], after.points[0], 1, message);
    close(after.scale / before.scale, 1, 0.001, `${message} CSS magnification`);
  } catch (error) { report.lastCameraCheck = { message, before, after }; throw error; }
}
function samePosition(value, expected) {
  // Remote moves retain the public 8-unit grid and <=10-unit pin snap policy.
  close(value.x, expected.x, 4.001, "Snapped move x");
  close(value.y, expected.y, 14.001, "Snapped move y");
  for (const key of ["x", "y"]) {
    if (expected[key] === 0) close(value[key], 0, 0.001, `Origin ${key}`);
    else assert.equal(Math.sign(value[key]), Math.sign(expected[key]), `Coordinate sign ${key}`);
  }
}

async function withPage(browser, url, debug, dpr, run) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 980 }, deviceScaleFactor: dpr, acceptDownloads: true });
  const page = await context.newPage();
  lastPage = page;
  const errors = [], queue = [], pending = new Map();
  let sequence = 0;
  page.on("pageerror", error => errors.push(error.message));
  // Fault fixtures enter through the persisted archive boundary before app
  // startup. A one-shot envelope avoids races with an older page's save timer.
  await page.addInitScript(() => {
    if (!["http:", "https:"].includes(location.protocol)) return;
    const saved = sessionStorage.getItem("signed.test.session-input");
    if (saved) {
      sessionStorage.setItem("netlistGraphBuilder.session.v2", saved);
      sessionStorage.removeItem("signed.test.session-input");
    }
  });
  // Deterministic host transport, with real remote dispatch/Debug checks/logging.
  // No application state is injected or changed by the test queue.
  await page.route("**/__ngb/workbench", async route => {
    const body = route.request().postDataJSON();
    let response = {};
    if (body.op === "join") response = { page: "signed", resume: "signed-test", connection: "signed-connection" };
    else if (body.op === "poll") response = { job: queue.shift() };
    else if (body.op === "grant") response = { granted: true };
    else if (body.op === "ack") { pending.get(body.id)?.(body); pending.delete(body.id); }
    await route.fulfill({ json: response });
  });
  async function command(name, args = [], opts = {}) {
    const id = `signed:${++sequence}`;
    let timer;
    try {
      return await Promise.race([
        new Promise(resolve => { pending.set(id, resolve); queue.push({ id, name, args: args.map(String), opts }); }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Command timed out: ${name} (${id})`)), 20000); })
      ]);
    } finally { clearTimeout(timer); pending.delete(id); }
  }
  async function ok(name, args = [], opts = {}) {
    const receipt = await command(name, args, opts);
    assert.equal(receipt.error, undefined, `${name}: ${JSON.stringify(receipt.error)}`);
    await settle(page);
    return receipt.result;
  }
  async function visit(enabled) {
    const entry = new URL(url);
    entry.searchParams.set("renderer", "svg");
    if (enabled) entry.searchParams.set("debug", "1");
    entry.hash = "ngb=signed-tests";
    await page.goto(entry.href);
    await page.locator("#remotePageLabel").filter({ hasText: "signed" }).waitFor();
    await ready(page, mounts.single);
  }
  async function load(moduleName = "signed_components") {
    await page.locator("#fileInput").setInputFiles(file(`signed-${++sequence}.v`, source));
    await page.locator("#statusBar").filter({ hasText: /Loaded signed-/ }).waitFor();
    await ok("module open", [moduleName]);
    await ok("view whole");
    await ready(page, mounts.single);
    const provider = { selected: await page.locator("#layoutProviderSelect").inputValue(), status: await page.locator("#providerStatus").innerText() };
    if (!report.providers.some(value => JSON.stringify(value) === JSON.stringify(provider))) report.providers.push(provider);
  }
  async function loadGolden(value) {
    const name = `signed-${++sequence}.json`;
    await page.locator("#goldenInput").setInputFiles(file(name, value));
    await page.locator("#statusBar").filter({ hasText: `Loaded Golden ${name}` }).waitFor();
    await ready(page, mounts.single);
    assert.ok(!/coordinates skipped/.test(await page.locator("#statusBar").innerText()), "Valid signed Golden must not fall back to automatic geometry");
  }
  async function restoreSession(value, size = { width: 1440, height: 980 }) {
    await page.evaluate(value => sessionStorage.setItem("signed.test.session-input", JSON.stringify(value)), value);
    await page.goto("about:blank");
    await page.setViewportSize(size);
    await visit(false);
    await page.locator("#statusBar").filter({ hasText: `Loaded ${value.sourceLabel}` }).waitFor();
    await ready(page, mounts.single);
  }
  const golden = async diagnostics => JSON.parse((await ok("golden save", [], diagnostics ? { diagnostics: true } : {})).text);
  const svg = async side => (await ok("svg export", ["signed.svg"], side ? { side } : {})).text;
  async function backend(value) {
    await ok("display renderer", [value]);
    const comparing = await page.locator("#compareMount").isVisible();
    for (const mount of comparing ? [mounts.A, mounts.B] : [mounts.single]) await ready(page, mount, value);
  }
  try {
    await visit(debug);
    const result = await run({ page, command, ok, visit, load, loadGolden, restoreSession, golden, svg, backend });
    assert.deepEqual(errors, [], "No uncaught browser errors");
    return result;
  } catch (error) {
    report.browserErrors = sanitizeLogDetails({ errors }).errors;
    await page.screenshot({ path: `${artifacts}/failure-dpr-${dpr}.png`, timeout: 5000 }).catch(() => {});
    throw error;
  } finally { await context.close(); }
}

async function ready(page, mount, backend) {
  await page.waitForFunction(({ mount, backend }) => {
    const value = document.querySelector(mount)?.__ngbViewportInspect?.();
    return value && !value.painting && (!backend || value.backend === backend);
  }, { mount, backend });
  await settle(page);
}
async function settle(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

// Inspect the committed renderer through its existing shared host API. Actual
// world->screen measurements remain independent of canonical viewport numbers.
async function frame(page, mount, points = [{ x: 0, y: 0 }]) {
  return page.locator(mount).evaluate(async (element, points) => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    const host = getViewportHost(element), rect = host.getViewportRect();
    // SVGPoint coordinates have float precision. A one-world-unit difference
    // becomes too small to measure reliably after a large-frame Fit/reframe.
    const scaleProbeSpan = 1024;
    const origin = host.sceneToScreen(0, 0), unit = host.sceneToScreen(scaleProbeSpan, 0);
    return { backend: host.backend, bounds: host.getContentBounds(), transform: host.getTransform(),
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      scale: Math.hypot(unit.x - origin.x, unit.y - origin.y) / scaleProbeSpan,
      lowDetail: host.backend === "canvas" ? (element.dataset.canvasDetail || element.querySelector("[data-canvas-detail]")?.dataset.canvasDetail) !== "full" :
        element.classList.contains("is-low-detail") || Boolean(element.closest(".compare-side.is-low-detail")),
      points: points.map(point => { const p = host.sceneToScreen(point.x, point.y); return { x: p.x, y: p.y }; }) };
  }, points);
}
async function anchor(page, mount, normalized = { x: 0.29, y: 0.67 }) {
  return page.locator(mount).evaluate(async (element, normalized) => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    const host = getViewportHost(element), rect = host.getViewportRect();
    const screen = { x: rect.left + rect.width * normalized.x, y: rect.top + rect.height * normalized.y };
    const world = host.screenToScene(screen.x, screen.y);
    return { screen, world: { x: world.x, y: world.y }, at: [rect.width * normalized.x, rect.height * normalized.y] };
  }, normalized);
}

async function checkGate(h) {
  assert.equal(await h.page.locator("[data-debug-editing]").isVisible(), false);
  const before = await h.golden();
  for (const [name, args, opts] of [["adjust mode", ["on"], {}], ["adjust move", ["cell:left_driver", -24, -24], {}],
    ["golden save", [], { diagnostics: true }]]) {
    const receipt = await h.command(name, args, opts);
    assert.equal(receipt.error.code, "DEBUG_REQUIRED");
    await assertFailureLog(h, receipt, "DEBUG_REQUIRED", name);
  }
  assert.deepEqual((await h.golden()).nodes, before.nodes);
  await h.visit(true);
  await ready(h.page, mounts.single);
  const disabled = await h.command("adjust move", ["cell:left_driver", -24, -24]);
  assert.equal(disabled.error.code, "ADJUST_DISABLED");
  await assertFailureLog(h, disabled, "ADJUST_DISABLED", "adjust move");
  return { ordinaryEditing: "blocked", diagnosticGate: "blocked", debugStillRequiresAdjust: true, logDetailsAndJsonl: true };
}

async function checkEditing(h) {
  const results = [];
  for (const backend of ["svg", "canvas"]) {
    await h.load(); await h.backend(backend); await h.ok("adjust mode", ["on"]);
    const base = await h.golden(true), movingId = "cell:left_driver";
    const reference = centre(node(base, "cell:right_driver"));
    const component = componentGeometry(base, "cell:right_driver");
    let largestDrift = 0, largestScaleError = 0;
    for (const target of [{ x: 0, y: 0 }, { x: -24, y: 20 }, { x: 20, y: -24 }, { x: -240, y: -180 }]) {
      const before = await frame(h.page, mounts.single, [reference]);
      const result = await h.ok("adjust move", [movingId, target.x, target.y]);
      samePosition(result.position, target);
      const after = await frame(h.page, mounts.single, [reference]);
      stableCamera(before, after, `${backend} quadrant move`);
      const current = await h.golden();
      samePosition(node(current, movingId), target);
      assert.deepEqual(current.nodes.filter(value => value.id !== movingId), base.nodes.filter(value => value.id !== movingId), "Other node world positions are stable");
    }
    await h.ok("adjust move", [movingId, 0, 0]);
    await h.ok("viewport fit");
    const dragNode = node(await h.golden(), movingId);
    const drag = await frame(h.page, mounts.single, [centre(dragNode), { x: dragNode.width / 2 - 32, y: dragNode.height / 2 - 32 }]);
    for (const point of drag.points) assert.ok(inside(point, drag.rect), "Cross-origin drag must stay inside the viewport");
    const dragCamera = await frame(h.page, mounts.single, [reference]);
    await h.page.mouse.move(drag.points[0].x, drag.points[0].y); await h.page.mouse.down();
    await h.page.mouse.move(drag.points[1].x, drag.points[1].y, { steps: 4 });
    await h.page.locator("#canvas.is-node-dragging").waitFor();
    await h.page.mouse.up();
    await h.page.locator("#canvas.is-node-dragging").waitFor({ state: "hidden" });
    await ready(h.page, mounts.single, backend);
    samePosition(node(await h.golden(), movingId), { x: -32, y: -32 });
    stableCamera(dragCamera, await frame(h.page, mounts.single, [reference]), "Mouse crossing origin");

    await h.ok("adjust move", [movingId, 0, 0]);
    const initial = await frame(h.page, mounts.single, [reference]);
    for (let cycle = 0; cycle < 20; cycle++) {
      for (const target of [{ x: -1200, y: -904 }, { x: 0, y: 0 }]) {
        await h.ok("adjust move", [movingId, target.x, target.y]);
        const current = await frame(h.page, mounts.single, [reference]);
        stableCamera(initial, current, `${backend} cycle ${cycle}`);
        largestDrift = Math.max(largestDrift, Math.hypot(current.points[0].x - initial.points[0].x, current.points[0].y - initial.points[0].y));
        largestScaleError = Math.max(largestScaleError, Math.abs(current.scale / initial.scale - 1));
      }
    }
    assert.deepEqual(componentGeometry(await h.golden(true), "cell:right_driver"), component, "Independent component routes and labels remain stable");
    const saved = await h.golden();
    for (const value of ["NaN", "Infinity", ""]) {
      // Errors intentionally reveal Log. Fix the viewport before measuring the
      // rejected command, rather than treating that independent resize as drift.
      await h.ok("ui panel", ["log", "open"]);
      const camera = await frame(h.page, mounts.single, [reference]);
      const receipt = await h.command("adjust move", [movingId, value, -24]);
      assert.equal(receipt.error.code, "INVALID_ARGUMENT");
      assert.deepEqual((await h.golden()).nodes, saved.nodes);
      stableCamera(camera, await frame(h.page, mounts.single, [reference]), `Rejected move ${String(value)}`);
      await assertFailureLog(h, receipt, "INVALID_ARGUMENT", "adjust move");
    }
    for (const value of [1e20, -1e20]) {
      await h.ok("ui panel", ["log", "open"]);
      const camera = await frame(h.page, mounts.single, [reference]);
      const receipt = await h.command("adjust move", [movingId, value, -24]);
      assert.equal(receipt.error.code, "geometry.spatial-index-invalid");
      assert.deepEqual((await h.golden()).nodes, saved.nodes);
      stableCamera(camera, await frame(h.page, mounts.single, [reference]), "Unusable index precision is rejected");
      await assertFailureLog(h, receipt, "geometry.spatial-index-invalid", "adjust move", /spatialIndex\.js/);
    }
    await h.ok("history back");
    samePosition(node(await h.golden(), movingId), { x: -1200, y: -904 });
    await h.ok("history forward");
    assert.deepEqual((await h.golden()).nodes, saved.nodes);
    const svgHash = sha(await h.svg());
    const beforeSwitch = await frame(h.page, mounts.single, [reference]);
    await h.backend(backend === "svg" ? "canvas" : "svg");
    const afterSwitch = await frame(h.page, mounts.single, [reference]);
    stableCamera(beforeSwitch, afterSwitch, "Backend switch");
    assert.equal(afterSwitch.lowDetail, beforeSwitch.lowDetail, "Actual magnification determines text LOD across backends");
    assert.equal(sha(await h.svg()), svgHash, "SVG export is independent of the active backend");
    await checkResize(h);
    await checkReframedZoom(h, movingId);
    results.push({ backend, cycles: 20, largestDriftCssPx: largestDrift, largestScaleError, svgSha256: svgHash });
  }
  return results;
}

function componentGeometry(golden, id) {
  const ids = new Set([id]);
  for (let changed = true; changed;) {
    changed = false;
    for (const edge of golden.edges) if (ids.has(edge.source) || ids.has(edge.target)) {
      for (const value of [edge.source, edge.target]) if (!ids.has(value)) { ids.add(value); changed = true; }
    }
  }
  return { nodes: golden.nodes.filter(value => ids.has(value.id)), edges: golden.edges.filter(value => ids.has(value.source)) };
}
function translatedGolden(golden, dx, dy) {
  return { ...golden, nodes: golden.nodes.map(value => ({ ...value, x: value.x + dx, y: value.y + dy })) };
}
function inside(point, rect) { return point.x > rect.left + 5 && point.x < rect.left + rect.width - 5 && point.y > rect.top + 5 && point.y < rect.top + rect.height - 5; }

async function checkResize(h) {
  for (const viewport of [{ width: 1520, height: 920 }, { width: 1440, height: 980 }]) {
    const middle = await anchor(h.page, mounts.single, { x: 0.5, y: 0.5 });
    const before = await frame(h.page, mounts.single, [middle.world]);
    await h.page.setViewportSize(viewport); await ready(h.page, mounts.single);
    const after = await frame(h.page, mounts.single, [middle.world]);
    samePoint(after.points[0], { x: after.rect.left + after.rect.width / 2, y: after.rect.top + after.rect.height / 2 }, 1, "Resize preserves the centre world point");
    close(after.scale / before.scale, 1, 0.001, "Resize preserves CSS magnification");
  }
}

async function checkReframedZoom(h, movingId) {
  await h.ok("adjust move", [movingId, -20000, -18000]);
  await h.ok("viewport fit");
  await h.ok("adjust move", [movingId, 0, 0]);
  const viewport = await h.ok("viewport get");
  assert.ok(viewport.scale < 0.25, "Shrinking a fitted large frame produces a valid raw scale below the old floor");
  const before = await frame(h.page, mounts.single);
  await h.ok("viewport zoom", [0.8]);
  const smaller = await frame(h.page, mounts.single);
  assert.ok(smaller.scale <= before.scale * 1.001 && smaller.scale >= before.scale * 0.799, "Remote zoom-out cannot reverse or jump after reframe");
  await h.ok("viewport zoom", [1.1]);
  const larger = await frame(h.page, mounts.single);
  close(larger.scale / smaller.scale, 1.1, 0.001, "Remote zoom-in remains a continuous step");
  const middle = await anchor(h.page, mounts.single, { x: 0.5, y: 0.5 });
  await h.page.mouse.move(middle.screen.x, middle.screen.y); await h.page.mouse.wheel(0, 100);
  await h.page.waitForTimeout(240); await settle(h.page);
  const wheel = await frame(h.page, mounts.single);
  assert.ok(wheel.scale <= larger.scale * 1.001, "Wheel zoom-out cannot reverse after reframe");
  const otherBackend = wheel.backend === "svg" ? "canvas" : "svg";
  await h.backend(otherBackend);
  const switched = await frame(h.page, mounts.single);
  stableCamera(wheel, switched, "Small raw scale backend switch");
  assert.equal(switched.lowDetail, wheel.lowDetail);
}

async function checkPersistence(h) {
  const negative = translatedGolden(await h.golden(), -2000, -2000);
  assert.ok(negative.nodes.every(value => value.x + value.width < 0 && value.y + value.height < 0));
  await h.loadGolden(negative);
  const expected = await h.golden();
  assert.deepEqual(expected.nodes, negative.nodes);
  assert.deepEqual((await frame(h.page, mounts.single)).transform, { x: 0, y: 0, scale: 1 }, "Golden loads by Fit");
  for (const key of ["viewportFrame", "transform", "camera"]) assert.equal(Object.hasOwn(expected, key), false, "Ordinary Golden does not acquire camera persistence");
  for (const key of ["edges", "diff", "quality", "svgSnapshot"]) assert.equal(Object.hasOwn(expected, key), false);
  assert.deepEqual((await h.golden(true)).nodes, expected.nodes);
  const reference = centre(expected.nodes[0]);
  const before = await frame(h.page, mounts.single, [reference]);
  assert.ok(before.bounds.x < 0 && before.bounds.y < 0 && before.bounds.x + before.bounds.width < 0 && before.bounds.y + before.bounds.height < 0, "Fit must not force world origin into an all-negative scene");
  const svgText = await h.svg(); await assertPaintBounds(h.page, svgText);
  await h.backend("canvas");
  stableCamera(before, await frame(h.page, mounts.single, [reference]));
  assert.equal(sha(await h.svg()), sha(svgText));
  await h.page.screenshot({ path: `${artifacts}/all-negative-canvas.png` });
  const backingSize = await canvasBuffer(h.page);
  for (const shift of [-1e6, 1e6]) {
    await h.loadGolden(translatedGolden(expected, shift, shift));
    const distant = await frame(h.page, mounts.single);
    close(distant.scale / before.scale, 1, 0.001, "Fit depends on span, not absolute distance from origin");
    assert.deepEqual(await canvasBuffer(h.page), backingSize, "Remote world coordinates do not enlarge the Canvas backing buffer");
  }
  await h.loadGolden(expected);

  await h.visit(false);
  for (const backend of ["svg", "canvas"]) {
    await h.backend(backend); await h.loadGolden(expected);
    assert.deepEqual((await h.golden()).nodes, expected.nodes, "Signed archive restores without granting Debug");
    const receipt = await h.command("adjust move", ["cell:left_driver", -24, -24]);
    assert.equal(receipt.error.code, "DEBUG_REQUIRED");
    await assertFailureLog(h, receipt, "DEBUG_REQUIRED", "adjust move");
  }
  // Preserve explicit legacy padding and absolute coordinates; then replace the
  // design through its normal file entry, retaining other meaningful settings.
  const legacy = structuredClone(expected);
  legacy.layoutOptions.layoutPolicy.spacing.topPadding = 800;
  legacy.layoutOptions.layoutPolicy.spacing.cellSpacing = 24;
  await h.loadGolden(legacy);
  assert.equal((await h.golden()).layoutOptions.layoutPolicy.spacing.topPadding, 800);
  assert.deepEqual((await h.golden()).nodes, expected.nodes);
  await h.page.locator("#addDesignInput").setInputFiles(file("signed_append.v", "module signed_append(input a,output y); BUF_X1 u(.A(a),.Z(y)); endmodule"));
  await h.page.locator("#statusBar").filter({ hasText: /signed_append/ }).waitFor();
  await h.ok("module open", ["signed_components"]);
  assert.equal((await h.golden()).layoutOptions.layoutPolicy.spacing.topPadding, 800, "Append preserves the existing coordinate base");
  await h.load();
  const fresh = await h.golden();
  assert.equal(fresh.layoutOptions.layoutPolicy.spacing.topPadding, 0, "New replacement design starts without legacy headroom");
  assert.equal(fresh.layoutOptions.layoutPolicy.spacing.cellSpacing, 24);
  const sessionRecovery = await checkSessionRecovery(h);
  return { allNegativeRoundTrip: true, ordinaryAndDiagnosticsAgree: true, defaultDebugStillDisabled: true,
    legacyPadding: 800, appendPadding: 800, newDesignPadding: 0, svgSha256: sha(svgText), sessionRecovery };
}

async function checkSessionRecovery(h) {
  const results = [];
  for (const backend of ["svg", "canvas"]) {
    await h.visit(true); await h.load(); await h.backend(backend);
    const geometry = await h.golden(), reference = centre(node(geometry, "cell:right_driver"));
    const diagnostic = await h.golden(true);
    await h.ok("viewport pan", [64, -30]); await h.ok("viewport zoom", [1.25]);
    const before = await frame(h.page, mounts.single, [reference]);
    const saved = await storedSession(h);
    assert.ok(saved.viewportFrame?.version === 1);
    for (const key of ["nodePositions", "nodeSizes"]) assert.equal(Object.hasOwn(saved, key), false, "Ordinary Session does not gain Single geometry persistence");
    await h.restoreSession(saved);
    assert.equal((await h.golden()).moduleName, saved.moduleName);
    assert.deepEqual((await h.golden()).nodes, geometry.nodes);
    stableCamera(before, await frame(h.page, mounts.single, [reference]), "Same-size Session restore");
    await h.backend(backend);
    stableCamera(before, await frame(h.page, mounts.single, [reference]), "Restored Session backend switch");

    const savedCentre = createViewportProjection(saved.viewportFrame.viewportSize, saved.viewportFrame.viewBox, saved.transform)
      .screenToScene(saved.viewportFrame.viewportSize.width / 2, saved.viewportFrame.viewportSize.height / 2);
    await h.restoreSession(saved, { width: 1520, height: 920 });
    const resized = await frame(h.page, mounts.single, [savedCentre]);
    samePoint(resized.points[0], { x: resized.rect.left + resized.rect.width / 2, y: resized.rect.top + resized.rect.height / 2 }, 1, "Different-size Session centre");
    close(resized.scale / before.scale, 1, 0.001, "Different-size Session preserves saved CSS magnification");
    assert.deepEqual((await h.golden()).nodes, geometry.nodes);

    // Missing frame has a legacy zero-origin reference, distinct from a new
    // signed Scene. Reconstruct the old extent from this simple fixture's
    // exported nodes/routes, using the existing legacy extent helper.
    await h.restoreSession(saved);
    const legacy = structuredClone(saved);
    delete legacy.viewportFrame;
    legacy.transform = { x: 53, y: -27, scale: 1.35 };
    const extent = computeSafeLayoutExtent(computeBoundsWithRoutes(diagnostic.nodes, diagnostic.edges), legacy.layoutPolicy.spacing.margin);
    await h.restoreSession(legacy);
    const actual = await frame(h.page, mounts.single, [reference]);
    const expectedProjection = createViewportProjection(actual.rect,
      { x: 0, y: 0, width: Math.max(640, Math.ceil(extent.width)), height: Math.max(420, Math.ceil(extent.height)) }, legacy.transform);
    samePoint(actual.points[0], expectedProjection.sceneToScreen(reference.x, reference.y), 1, "Legacy Session extent conversion");
    close(actual.scale / expectedProjection.scale, 1, 0.001, "Legacy Session magnification");

    for (const corruption of ["version", "size"]) {
      const damaged = structuredClone(saved);
      if (corruption === "version") damaged.viewportFrame.version = 99;
      else damaged.viewportFrame.viewportSize.width = 0;
      await h.restoreSession(damaged);
      const restored = await h.golden();
      assert.equal(restored.moduleName, saved.moduleName);
      assert.deepEqual(restored.nodes, geometry.nodes, "Bad camera frame preserves the valid source and geometry");
      assert.deepEqual((await frame(h.page, mounts.single)).transform, { x: 0, y: 0, scale: 1 }, "Bad frame fits only the camera");
      await assertFrameWarning(h, corruption);
    }
    results.push({ backend, sameSize: true, differentSize: true, legacyExtent: true,
      unknownVersionFitsCamera: true, invalidSizeFitsCamera: true, originalWarningDetailsAndJsonl: true });
  }
  return results;
}

async function storedSession(h) {
  const viewport = await h.ok("viewport get");
  await h.page.waitForFunction(viewport => {
    const saved = JSON.parse(sessionStorage.getItem("netlistGraphBuilder.session.v2") || "null");
    return saved?.viewportFrame && saved.moduleName === "signed_components" &&
      ["x", "y", "scale"].every(key => saved.transform[key] === viewport[key]);
  }, viewport);
  return h.page.evaluate(() => JSON.parse(sessionStorage.getItem("netlistGraphBuilder.session.v2")));
}

async function checkCompare(h) {
  const single = await h.golden();
  await h.ok("compare enter"); await h.ok("compare module", ["A", "signed_components"]);
  await h.ok("compare module", ["B", "signed_leaf"]); await h.ok("compare apply");
  await h.ok("compare split", ["horizontal"]);
  await h.ok("compare cone", [], { whole: true }); await h.ok("compare sync-viewport", ["off"]);
  await h.ok("compare sync-selection", ["off"]); await h.ok("adjust mode", ["on"]);
  await h.ok("adjust move", ["cell:left_driver", -900, -704], { side: "A" });
  await h.ok("adjust move", ["cell:gate_in_leaf", 1104, 800], { side: "B" });
  // Deliberately unequal container dimensions exercise conversion rather than
  // accidental equality of raw transforms. This changes test geometry only.
  await h.page.addStyleTag({ content: "#compareMount.is-horizontal { grid-template-columns: 2fr 3fr; }" });
  await settle(h.page);
  const combinations = [];
  for (const [left, right] of [["svg", "svg"], ["canvas", "canvas"], ["svg", "canvas"], ["canvas", "svg"]]) {
    await h.backend(left === "svg" && right === "svg" ? "svg" : "canvas");
    if (left !== right) {
      const mount = left === "svg" ? mounts.A : mounts.B;
      await h.page.locator(`${mount} .schematic-canvas-base`).evaluate(canvas => canvas.dispatchEvent(new Event("contextlost", { cancelable: true })));
      await ready(h.page, mount, "svg");
      await assertFallbackLog(h, left === "svg" ? "signed_components" : "signed_leaf");
    }
    await ready(h.page, mounts.A, left); await ready(h.page, mounts.B, right);
    await h.ok("viewport fit");
    const before = await pairFrames(h.page);
    assert.notDeepEqual(before[0].bounds, before[1].bounds);
    assert.ok(Math.abs(before[0].rect.width - before[1].rect.width) > 20);
    await h.ok("compare sync-viewport", ["off"]);
    await h.ok("viewport pan", [37, -23], { side: "A" });
    const independent = await pairFrames(h.page);
    assertDelta(before[0], independent[0], 37, -23); stableCamera(before[1], independent[1], "Unlinked Compare isolation");
    await h.ok("compare sync-viewport", ["on"]);
    const panBefore = await pairFrames(h.page);
    await h.ok("viewport pan", [-29, 17], { side: "A" });
    const panAfter = await pairFrames(h.page);
    for (let side = 0; side < 2; side++) assertDelta(panBefore[side], panAfter[side], -29, 17);
    const anchors = await Promise.all([mounts.A, mounts.B].map(mount => anchor(h.page, mount)));
    const zoomBefore = await pairFrames(h.page);
    await h.ok("viewport zoom", [1.3], { side: "A", at: anchors[0].at });
    const zoomAfter = await Promise.all([mounts.A, mounts.B].map((mount, index) => frame(h.page, mount, [anchors[index].world])));
    close(zoomAfter[0].scale / zoomBefore[0].scale, zoomAfter[1].scale / zoomBefore[1].scale, 0.001, "Compare common zoom factor");
    for (let side = 0; side < 2; side++) samePoint(zoomAfter[side].points[0], anchors[side].screen, 1, "Normalized Compare zoom anchor");
    await linkedMousePan(h);
    await linkedWheel(h);
    for (const [factor, repeated] of [[1e12, 2], [1e-12, 0.5]]) {
      const limitBefore = await pairFrames(h.page);
      await h.ok("viewport zoom", [factor], { side: "A" });
      const atLimit = await pairFrames(h.page);
      close(atLimit[0].scale / limitBefore[0].scale, atLimit[1].scale / limitBefore[1].scale, 0.001, "Both sides accept the same bounded factor");
      await h.ok("viewport zoom", [repeated], { side: "A" });
      const stopped = await pairFrames(h.page);
      for (let side = 0; side < 2; side++) stableCamera(atLimit[side], stopped[side], "Linked zoom stops together");
    }
    await h.ok("viewport fit");
    const otherSvg = sha(await h.svg("B")), cameraBeforeEdit = await pairFrames(h.page);
    await h.ok("adjust move", ["cell:left_driver", -704, -608], { side: "A" });
    assert.equal(sha(await h.svg("B")), otherSvg, "Editing A preserves B's world geometry");
    const cameraAfterEdit = await pairFrames(h.page);
    for (let side = 0; side < 2; side++) stableCamera(cameraBeforeEdit[side], cameraAfterEdit[side], "Compare edit reframe");
    combinations.push({ left, right, panCssPixels: true, normalizedZoomAnchor: true, commonLimits: true, isolatedGeometry: true });
  }
  await h.ok("compare exit");
  assert.deepEqual((await h.golden()).nodes, single.nodes, "Compare never mutates hidden Single geometry");
  return combinations;
}
async function pairFrames(page) { return Promise.all([mounts.A, mounts.B].map(mount => frame(page, mount))); }
function assertDelta(before, after, x, y) {
  samePoint({ x: after.points[0].x - before.points[0].x, y: after.points[0].y - before.points[0].y }, { x, y }, 1, "CSS pan delta");
  close(after.scale / before.scale, 1, 0.001, "Pan preserves magnification");
}
async function linkedMousePan(h) {
  const start = await h.page.locator(mounts.A).evaluate(async element => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    const host = getViewportHost(element), rect = host.getViewportRect();
    return [30, rect.width - 90].flatMap(x => [40, rect.height - 70].map(y => ({ x: rect.left + x, y: rect.top + y })))
      .find(point => !host.hitTest(point.x, point.y));
  });
  assert.ok(start, "A blank Compare pan target exists");
  const before = await pairFrames(h.page);
  await h.page.mouse.move(start.x, start.y); await h.page.mouse.down();
  await h.page.mouse.move(start.x + 36, start.y + 24, { steps: 4 }); await h.page.mouse.up();
  await settle(h.page);
  const after = await pairFrames(h.page);
  for (let side = 0; side < 2; side++) assertDelta(before[side], after[side], 36, 24);
}
async function linkedWheel(h) {
  const anchors = await Promise.all([mounts.A, mounts.B].map(mount => anchor(h.page, mount, { x: 0.61, y: 0.38 })));
  const before = await pairFrames(h.page);
  await h.page.mouse.move(anchors[0].screen.x, anchors[0].screen.y); await h.page.mouse.wheel(0, -150);
  await h.page.waitForTimeout(240); // Existing wheel gesture settlement is intentionally debounced.
  await settle(h.page);
  const after = await Promise.all([mounts.A, mounts.B].map((mount, index) => frame(h.page, mount, [anchors[index].world])));
  assert.ok(after[0].scale > before[0].scale);
  close(after[0].scale / before[0].scale, after[1].scale / before[1].scale, 0.001, "Real wheel shares a common factor");
  for (let side = 0; side < 2; side++) samePoint(after[side].points[0], anchors[side].screen, 1, "Real wheel anchor");
}

async function checkDprs(browser, url) {
  const results = [];
  for (const dpr of dprs) results.push(await withPage(browser, url, true, dpr, async h => {
    const kinds = new Set(), cases = [];
    assert.equal(await h.page.evaluate(() => devicePixelRatio), dpr);
    for (const moduleName of ["signed_components", "signed_bus", "signed_hierarchy"]) {
      await h.load(moduleName);
      await h.backend("svg");
      if (moduleName === "signed_bus" && await h.page.locator("#netlistConnectionModeSelect").inputValue() !== "bus") {
        const control = h.page.locator("#netlistConnectionModeSelect");
        for (const menu of await control.locator("xpath=ancestor::details").all())
          if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
        await control.selectOption("bus");
        await h.page.locator(`${mounts.single} [data-bus-tap-net]`).first().waitFor();
      }
      await ready(h.page, mounts.single);
      const negative = translatedGolden(await h.golden(), -2000, -2000);
      assert.ok(negative.nodes.every(value => value.x + value.width < 0 && value.y + value.height < 0), "DPR fixture must be entirely negative");
      await h.loadGolden(negative);
      assert.deepEqual((await h.golden()).nodes, negative.nodes, "DPR reload must preserve actual signed world coordinates");
      await h.backend("svg"); await h.ok("viewport fit");
      const svgText = await h.svg(); await assertPaintBounds(h.page, svgText);
      const probes = await hitProbes(h.page, svgText);
      assert.equal(probes.length, 50);
      const svgHits = await probeHits(h.page, probes);
      for (const hit of svgHits) if (hit) kinds.add(hit[0]);
      const before = await frame(h.page, mounts.single, probes.slice(0, 1));
      assert.ok(before.bounds.x < 0 && before.bounds.y < 0 && before.bounds.x + before.bounds.width < 0 && before.bounds.y + before.bounds.height < 0,
        "DPR Scene must remain entirely negative after Fit");
      await h.backend("canvas");
      stableCamera(before, await frame(h.page, mounts.single, probes.slice(0, 1)), `DPR ${dpr} backend reframe`);
      assert.deepEqual((await h.golden()).nodes, negative.nodes, "Canvas DPR switch must preserve actual signed world coordinates");
      assert.deepEqual(await probeHits(h.page, probes), svgHits, `${moduleName} fixed ObjectRef hits at DPR ${dpr}`);
      assert.equal(sha(await h.svg()), sha(svgText));
      const buffer = await canvasBuffer(h.page);
      assert.equal(buffer.width, buffer.expectedWidth); assert.equal(buffer.height, buffer.expectedHeight);
      cases.push({ moduleName, matchingHits: 50, svgSha256: sha(svgText), buffer });
    }
    for (const kind of ["node", "pin", "wire", "bus-tap"]) assert.ok(kinds.has(kind), `DPR ${dpr} must exercise ${kind}`);
    return { dpr, kinds: [...kinds].sort(), cases };
  }));
  return results;
}
async function canvasBuffer(page) {
  return page.locator(mounts.single).evaluate(mount => {
    const canvas = mount.querySelector(".schematic-canvas-base"), rect = mount.getBoundingClientRect();
    return { width: canvas.width, height: canvas.height, expectedWidth: Math.ceil(rect.width * devicePixelRatio), expectedHeight: Math.ceil(rect.height * devicePixelRatio) };
  });
}
async function assertPaintBounds(page, text) {
  const result = await page.evaluate(text => {
    const svg = document.importNode(new DOMParser().parseFromString(text, "image/svg+xml").documentElement, true);
    svg.style.cssText = "position:fixed;left:-20000px;top:-20000px;visibility:hidden";
    document.body.append(svg);
    try {
      const frame = svg.viewBox.baseVal, painted = svg.querySelector(".schematic-content").getBBox();
      return { bounds: { x: frame.x, y: frame.y, width: frame.width, height: frame.height },
        painted: { x: painted.x, y: painted.y, width: painted.width, height: painted.height } };
    } finally { svg.remove(); }
  }, text);
  const { bounds, painted } = result;
  assert.ok(Object.values(bounds).every(Number.isFinite) && bounds.width > 0 && bounds.height > 0);
  assert.ok(painted.x >= bounds.x - 0.1 && painted.y >= bounds.y - 0.1 &&
    painted.x + painted.width <= bounds.x + bounds.width + 0.1 && painted.y + painted.height <= bounds.y + bounds.height + 0.1,
  `Export clips painted content: ${JSON.stringify(result)}`);
}
async function hitProbes(page, svgText) {
  return page.locator(mounts.single).evaluate(async (element, text) => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    const host = getViewportHost(element), rect = host.getViewportRect();
    const svg = document.importNode(new DOMParser().parseFromString(text, "image/svg+xml").documentElement, true);
    svg.style.cssText = "position:fixed;left:-20000px;top:-20000px;visibility:hidden"; document.body.append(svg);
    const points = [], seen = new Set();
    const add = point => {
      const screen = host.sceneToScreen(point.x, point.y), key = `${point.x},${point.y}`;
      if (seen.has(key) || screen.x <= rect.left + 5 || screen.x >= rect.right - 5 || screen.y <= rect.top + 5 || screen.y >= rect.bottom - 5) return;
      const hit = host.hitTest(screen.x, screen.y);
      if (!hit) return;
      seen.add(key); points.push({ x: point.x, y: point.y, kind: hit.kind });
    };
    try {
      for (const item of svg.querySelectorAll("circle[data-pin-name], [data-bus-tap-net] text, [data-bus-tap-net] line")) {
        const box = item.getBBox(); add({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
      }
      for (const path of svg.querySelectorAll("path.wire-hit-area")) {
        for (const fraction of [0.2, 0.35, 0.5, 0.65, 0.8]) add(path.getPointAtLength(path.getTotalLength() * fraction));
      }
      for (const shape of svg.querySelectorAll(".node-shape")) {
        const box = shape.getBBox();
        for (const x of [0.3, 0.4, 0.5, 0.6, 0.7]) for (const y of [0.35, 0.5, 0.65]) add({ x: box.x + box.width * x, y: box.y + box.height * y });
      }
      const chosen = [];
      for (const kind of ["pin", "wire", "bus-tap", "node"]) {
        const sample = points.find(point => point.kind === kind); if (sample) chosen.push(sample);
      }
      for (const point of points) if (!chosen.includes(point) && chosen.length < 48) chosen.push(point);
      for (const x of [10, rect.width - 10]) for (const y of [10, rect.height - 10]) {
        const screen = { x: rect.left + x, y: rect.top + y };
        if (!host.hitTest(screen.x, screen.y) && chosen.length < 50) {
          const world = host.screenToScene(screen.x, screen.y); chosen.push({ x: world.x, y: world.y, kind: "empty" });
        }
      }
      return chosen;
    } finally { svg.remove(); }
  }, svgText);
}
async function probeHits(page, probes) {
  return page.locator(mounts.single).evaluate(async (element, probes) => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    const { createViewportProjection } = await import("/src/foundation/viewport.js");
    const host = getViewportHost(element);
    const projection = createViewportProjection(host.getViewportRect(), host.getContentBounds(), host.getTransform());
    return probes.map(point => {
      const screen = host.sceneToScreen(point.x, point.y), restored = host.screenToScene(screen.x, screen.y);
      const roundTrip = host.sceneToScreen(restored.x, restored.y);
      if (Math.hypot(roundTrip.x - screen.x, roundTrip.y - screen.y) > 1) throw new Error("Rendered host projection round trip exceeds 1 CSS px");
      const mathematical = projection.sceneToScreen(point.x, point.y);
      const world = projection.screenToScene(mathematical.x, mathematical.y);
      const pureRoundTrip = projection.sceneToScreen(world.x, world.y);
      if (Math.hypot(pureRoundTrip.x - mathematical.x, pureRoundTrip.y - mathematical.y) > 1e-8) throw new Error("Pure signed projection round trip exceeds 1e-8 CSS px");
      const hit = host.hitTest(screen.x, screen.y);
      if (!hit) return null;
      if (["wire", "bus-tap"].includes(hit.kind)) return [hit.kind, hit.netName];
      if (hit.kind === "pin") return [hit.kind, hit.nodeId, hit.pinName, hit.terminalId];
      return [hit.kind, hit.nodeId];
    });
  }, probes);
}
async function assertFailureLog(h, receipt, code, operation, sourcePattern) {
  await h.ok("ui panel", ["log", "open"]);
  const entry = h.page.locator("#processLogList li").filter({ hasText: receipt.id });
  assert.equal(await entry.count(), 1, "One owning error per failed command");
  const detailsElement = entry.locator("details");
  if (!await detailsElement.evaluate(element => element.open)) await entry.locator("summary").click();
  const details = JSON.parse(await entry.locator("details[open] pre").innerText());
  assert.equal(details.code, code); assert.equal(details.operation, operation);
  assert.equal(details.requestId, receipt.id); assert.ok(details.documentId && details.error.stack);
  if (sourcePattern) assert.match(details.error.stack, sourcePattern, "Log retains the original geometry error location");
  const rows = await exportedLogRows(h);
  assert.deepEqual(rows.filter(row => row.details?.requestId === receipt.id).map(row => row.details), [details]);
  await h.ok("ui panel", ["log", "close"]);
}
async function assertFrameWarning(h, corruption) {
  await h.ok("ui panel", ["log", "open"]);
  const entry = h.page.locator("#processLogList li").filter({ hasText: "viewport.frame-invalid" });
  assert.equal(await entry.count(), 1, "One warning owns a damaged Session frame");
  await entry.locator("summary").click();
  const details = JSON.parse(await entry.locator("details[open] pre").innerText());
  assert.equal(details.operation, "session.restore"); assert.equal(details.code, "viewport.frame-invalid");
  assert.equal(details.outcome, "fit"); assert.equal(details.moduleName, "signed_components");
  assert.ok(details.documentId && details.sessionId);
  assert.match(details.error.stack, /normalizeViewportFrame|normalizeWorldBounds/);
  assert.match(details.error.message, corruption === "version" ? /unsupported-frame/ : /non-positive-size/);
  const rows = await exportedLogRows(h);
  const warnings = rows.filter(row => row.details?.code === "viewport.frame-invalid");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].level, "warning"); assert.deepEqual(warnings[0].details, details);
  await h.ok("ui panel", ["log", "close"]);
}
async function assertFallbackLog(h, moduleName) {
  await h.ok("ui panel", ["log", "open"]);
  const entry = h.page.locator("#processLogList li").filter({ hasText: "render.canvas-context-lost" }).last();
  await entry.locator("summary").click();
  const details = JSON.parse(await entry.locator("details[open] pre").innerText());
  assert.equal(details.operation, "render.canvas"); assert.equal(details.fallbackBackend, "svg");
  assert.equal(details.moduleName, moduleName); assert.ok(details.error.stack);
  const rows = await exportedLogRows(h);
  assert.deepEqual(rows.filter(row => row.details?.code === "render.canvas-context-lost" && row.details.moduleName === moduleName)
    .map(row => row.details), [details]);
  await h.ok("ui panel", ["log", "close"]);
}
async function exportedLogRows(h) {
  const download = h.page.waitForEvent("download");
  await h.page.locator("#exportProcessLogButton").click();
  let text = "";
  for await (const chunk of await (await download).createReadStream()) text += chunk.toString("utf8");
  const rows = text.trim().split("\n").map(JSON.parse);
  assert.ok(!text.includes(source), "Logs never contain the complete source fixture");
  await writeFile(`${artifacts}/process-log-${++logExportSequence}.jsonl`, text);
  return rows;
}
