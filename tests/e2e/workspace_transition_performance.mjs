// Use the same probe against both checkouts. Run from the current checkout:
// NGB_TRANSITION_ROOT=../baseline node tests/e2e/workspace_transition_performance.mjs
// node tests/e2e/workspace_transition_performance.mjs
// Results are JSON on stdout. An extra structuredClone run is excluded from
// the timed samples. NGB_TRANSITION_RUNS sets their count (default 3).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { loadavg } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = resolve(process.env.NGB_TRANSITION_ROOT || fileURLToPath(new URL("../..", import.meta.url)));
const runs = Number(process.env.NGB_TRANSITION_RUNS || 3);
assert.ok(Number.isInteger(runs) && runs >= 1 && runs <= 20);
const provider = process.env.NGB_INTERACTION_PROVIDER || DEFAULT_LAYOUT_PROVIDER_ID;
const viewport = { width: 1440, height: 900 };
const lanes = 100, depth = 100;
const source = makeSource();
const report = { root, provider, viewport, lanes, depth, sourceSha256: createHash("sha256").update(source).digest("hex"),
  loadAverage: loadavg(), samples: [],
  window: "Whole click capture through the second frame after onRendered. TBT uses the part of each Long Task in this window above 50 ms.",
  input: "CDP timestamp to captured input, in milliseconds. Transform counts sample the old Focused SVG on animation frames.",
  transport: "post measures synchronous postMessage. firstRead measures the first access to event.data. The separate cloneProbe copies the same payload types on the main thread." };
await runBrowserTest(async ({ browser, url }) => {
  report.browser = browser.version();
  for (let i = 0; i < runs; i++) {
    const sample = await measure(browser, url, false);
    report.samples.push(sample);
    console.error(JSON.stringify({ run: i + 1, ...sample }));
  }
  const clone = await measure(browser, url, true);
  report.cloneProbe = clone.worker;
}, { root, chromium, executablePath: process.env.NGB_CHROME });
report.median = {
  readyMs: median(item => item.readyMs), blockingMs: median(item => item.blockingMs),
  longestTaskMs: median(item => item.longTasks.maxMs || 0), longTaskCount: median(item => item.longTasks.count),
  frameP95Ms: median(item => item.frameGaps.p95Ms), frameMaxMs: median(item => item.frameGaps.maxMs),
  panDelayP95Ms: median(item => item.panInputDelay.p95Ms), wheelDelayP95Ms: median(item => item.wheelInputDelay.p95Ms),
  panChanges: median(item => item.panChanges), zoomChanges: median(item => item.zoomChanges),
  postMs: median(item => item.worker.find(message => message.operation === "post")?.ms),
  firstReadMs: median(item => item.worker.find(message => message.operation === "firstRead")?.ms)
};
console.log(JSON.stringify(report, null, 2));

function median(read) {
  const values = report.samples.map(read).sort((a, b) => a - b);
  if (!values.every(Number.isFinite)) return null;
  return (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2;
}

// Parallel scalar chains keep the same 10,200 nodes and 10,100 edges in
// every run, without buses, collapse, synthetic fanout hubs or huge extents.
function makeSource() {
  const columns = Array.from({ length: depth }, (_, i) => i);
  const rows = Array.from({ length: lanes }, (_, i) => i);
  const lines = ["module transition(" + rows.map(i => "input a" + i + ", output y" + i).join(", ") + ");"];
  for (const i of rows) {
    const wire = j => "n_" + i + "_" + j;
    lines.push("wire " + columns.slice(1).map(wire).join(",") + ";");
    for (const j of columns) {
      const input = j === 0 ? "a" + i : wire(j);
      const output = j === depth - 1 ? "y" + i : wire(j + 1);
      lines.push("BUF_X1 u_" + i + "_" + j + " (.A(" + input + "), .Z(" + output + "));");
    }
  }
  return lines.join("\n") + "\nendmodule\n";
}

async function measure(browser, url, cloneProbe) {
  // A fresh context prevents a prior Whole layout or session restore from
  // masking the first switch. Search-first and Focused prime the document IR.
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.setDefaultTimeout(90000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.addInitScript(installProbe, cloneProbe);
    await page.route("**/app/workspace_render_controller.js", async route => {
      const response = await route.fetch();
      const original = await response.text();
      const marker = "onRendered?.(graph);";
      assert.equal(original.split(marker).length, 2);
      await route.fulfill({ response, body: original.replace(marker, "window.transitionProbe.finish(graph); " + marker) });
    });
    await page.goto(url);
    await page.locator("#schematicMount svg").waitFor();
    const picker = page.locator("#layoutProviderSelect");
    if (await picker.inputValue() !== provider) {
      await page.locator("#settingsMenu > summary").click();
      await page.locator("#layoutMenu > summary").click();
      await picker.selectOption(provider);
      await page.keyboard.press("Escape");
      await page.locator("#statusBar").filter({ hasText: /Ready/ }).waitFor();
    }
    assert.equal(await picker.inputValue(), provider);
    await page.locator("#fileInput").setInputFiles({ name: "transition.v", mimeType: "text/plain", buffer: Buffer.from(source) });
    await page.locator("#workspaceMode").filter({ hasText: "Search-first" }).waitFor();
    await page.locator("#searchInput").fill("u_50_50");
    await page.locator('.search-result[title="u_50_50"] .search-result-main').click();
    await page.locator("#workspaceMode").filter({ hasText: "Focused" }).waitFor();
    await page.locator('#schematicMount [data-node-id="cell:u_50_50"]').waitFor({ state: "attached" });
    const button = await page.locator("#wholeViewButton").boundingBox();
    const origin = await page.evaluate(async () => {
      const { getViewportHost } = await import("/src/ui/viewport_host.js");
      const canvas = document.querySelector("#canvas"), box = canvas.getBoundingClientRect();
      const mount = document.querySelector("#schematicMount");
      window.transitionProbe.arm(mount, getViewportHost(mount));
      for (const dx of [70, 120, 200]) for (const dy of [120, 170, 230]) {
        const x = box.x + dx, y = box.y + dy, hit = document.elementFromPoint(x, y);
        if (canvas.contains(hit) && !hit.closest("[data-node-id], [data-edge-id]")) return { x, y };
      }
      throw new Error("Missing blank pan origin");
    });
    const cdp = await context.newCDPSession(page);
    const click = page.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
    const done = page.waitForFunction(() => window.transitionProbe.done, null, { timeout: 180000 });
    await Promise.all([done, click, cloneProbe ? null : gestures(cdp, origin, done)]);
    const sample = await page.evaluate(() => window.transitionProbe.summary());
    assert.equal(sample.provider, provider);
    assert.equal(sample.nodes, lanes * (depth + 2));
    assert.equal(sample.edges, lanes * (depth + 1));
    assert.deepEqual(errors, []);
    const requests = sample.worker.filter(item => item.operation === "post");
    if (provider === DEFAULT_LAYOUT_PROVIDER_ID) {
      assert.equal(requests.length, 1, "The gestures must not start additional layout work");
      assert.equal(sample.worker.filter(item => item.operation === "firstRead").length, 1);
    }
    const request = requests.find(item => item.kind === "workspace");
    if (request) {
      assert.ok(request.resident, "The current document was not primed on this Worker");
      assert.equal(request.sources, false, "Focused to Whole must reuse its Worker document");
      if (!cloneProbe) {
        assert.ok(sample.panChanges && sample.zoomChanges, "The old Focused view must respond to both gestures");
      }
    }
    return sample;
  } catch (error) {
    console.error({ errors, status: await page.locator("#statusBar").textContent(),
      mode: await page.locator("#workspaceMode").textContent() });
    throw error;
  } finally { await context.close(); }
}

// Send timestamped CDP input on a wall clock. Waiting for each acknowledgement
// would stop generating user input precisely when the renderer is blocked.
async function gestures(cdp, { x, y }, done) {
  let active = true, failure;
  const pending = [];
  done.then(() => { active = false; }, () => { active = false; });
  function send(type, options) {
    pending.push(cdp.send("Input.dispatchMouseEvent", { type, x, y, timestamp: Date.now() / 1000, ...options })
      .catch(error => { failure ??= error; active = false; }));
  }
  await sleep(50);
  for (let tick = 0; active; tick++) {
    const i = tick % 40;
    const direction = tick % 80 < 40 ? 1 : -1;
    if (i === 0) send("mouseMoved", {});
    else if (i === 1) send("mousePressed", { button: "left", buttons: 1, clickCount: 1 });
    else if (i <= 16) send("mouseMoved", { button: "left", buttons: 1, x: x + direction * i * 2, y: y + direction * i });
    else if (i === 17) send("mouseReleased", { button: "left", clickCount: 1, x: x + direction * 32, y: y + direction * 16 });
    else if (i >= 20 && i < 38) send("mouseWheel", { deltaX: 0, deltaY: i < 29 ? -15 : 15 });
    await sleep(20);
  }
  await Promise.all(pending);
  if (failure) throw failure;
}

function installProbe(cloneProbe) {
  const worker = [], frames = [], tasks = [], pan = [], zoom = [];
  let mount, host, drawing, camera, start, ready, end, result, panChanges = 0, zoomChanges = 0;
  const ongoing = () => start !== undefined && ready === undefined;
  const observer = new PerformanceObserver(list => tasks.push(...list.getEntries()));
  observer.observe({ type: "longtask" });
  function frame() {
    frames.push(performance.now());
    if (!ongoing()) return;
    if (drawing === mount.firstElementChild) {
      const next = host.getTransform();
      if (camera.scale !== next.scale) zoomChanges++;
      else if (camera.x !== next.x || camera.y !== next.y) panChanges++;
      camera = next;
    }
    requestAnimationFrame(frame);
  }
  function stats(values) {
    const sorted = [...values].sort((a, b) => a - b);
    return { count: values.length, p95Ms: sorted[Math.ceil(sorted.length * .95) - 1] ?? null, maxMs: sorted.at(-1) ?? null };
  }
  window.transitionProbe = {
    arm(target, viewport) {
      if (!PerformanceObserver.supportedEntryTypes.includes("longtask")) throw new Error("Long Task API required");
      mount = target; host = viewport;
      document.querySelector("#wholeViewButton").addEventListener("click", () => {
        start = performance.now();
        drawing = mount.firstElementChild;
        camera = host.getTransform();
        frames.push(start);
        requestAnimationFrame(frame);
      }, { capture: true, once: true });
    },
    finish(graph) {
      if (!ongoing()) return;
      ready = performance.now();
      result = { nodes: graph.nodes.length, edges: graph.edges.length, provider: graph.layoutProvider,
        backend: mount.dataset.renderBackend || "svg" };
      requestAnimationFrame(() => requestAnimationFrame(() => {
        end = performance.now();
        frames.push(end);
        window.transitionProbe.done = true;
      }));
    },
    summary() {
      tasks.push(...observer.takeRecords());
      observer.disconnect();
      const intervals = tasks.filter(task => task.startTime < end && task.startTime + task.duration > start)
        .map(task => ({ startMs: Math.max(0, task.startTime - start),
          durationMs: Math.min(end, task.startTime + task.duration) - Math.max(start, task.startTime) }));
      const long = intervals.map(task => task.durationMs);
      return { ...result, readyMs: ready - start, paintProxyMs: end - start,
        blockingMs: long.reduce((sum, duration) => sum + Math.max(0, duration - 50), 0),
        longTasks: { ...stats(long), intervals }, frameGaps: stats(frames.slice(1).map((value, i) => value - frames[i])),
        panChanges, zoomChanges, panInputDelay: stats(pan), wheelInputDelay: stats(zoom), worker };
    }
  };
  for (const type of ["pointermove", "wheel"]) document.addEventListener(type, event => {
    if (!ongoing() || !event.target.closest("#canvas") || (type === "pointermove" && !event.buttons)) return;
    (type === "wheel" ? zoom : pan).push(Math.max(0, performance.now() - event.timeStamp));
  }, { capture: true, passive: true });
  const clone = data => {
    if (!cloneProbe) return undefined;
    const before = performance.now();
    structuredClone(data);
    return performance.now() - before;
  };
  window.Worker = new Proxy(window.Worker, { construct(target, args) {
    const instance = Reflect.construct(target, args);
    const file = String(args[0]).split("/").at(-1);
    const send = instance.postMessage.bind(instance);
    let kind, cachedScope;
    instance.postMessage = (data, ...args) => {
      const before = performance.now();
      const sent = send(data, ...args);
      const ms = performance.now() - before;
      if (ongoing()) {
        kind = data.request?.kind || file;
        worker.push({ file, kind, operation: "post", ms, startMs: before - start,
          sources: Boolean(data.request?.sources), resident: Boolean(cachedScope && cachedScope === data.request?.scope),
          structuredCloneMs: clone(data) });
      }
      if (data.request?.sources?.moduleLibrary) cachedScope = data.request.scope;
      return sent;
    };
    instance.addEventListener("message", event => {
      if (!ongoing()) return;
      const before = performance.now(), data = event.data;
      const ms = performance.now() - before;
      if (data.result) worker.push({ file, kind, operation: "firstRead", ms, startMs: before - start, structuredCloneMs: clone(data) });
    });
    return instance;
  } });
}
