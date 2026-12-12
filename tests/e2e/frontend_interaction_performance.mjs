import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { arch, loadavg, platform, release } from "node:os";
import { performance } from "node:perf_hooks";
import { DEFAULT_AIG_VIEW_STYLE } from "../../src/domains/aig/aig_presentation.js";
import { sanitizeLogDetails } from "../../src/foundation/log_details.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { runBrowserTest } from "./browser_test_session.mjs";
import { connectCanvasBenchmarkHost, focusWholeCanvasTarget, installCanvasBaselineObserver,
  measureCanvasHitIndex, measureWholeMount } from "./canvas_baseline_observer.mjs";
import { installInteractionObserver } from "./interaction_observer.mjs";
import { startInteractionTrace } from "./interaction_trace.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const canvasBaseline = process.env.NGB_CANVAS_BASELINE === "1";
const paired = process.env.NGB_CANVAS_BACKEND_PAIR === "1";
const renderer = process.env.NGB_CANVAS_BACKEND || "svg";
assert.ok(["svg", "canvas"].includes(renderer), "NGB_CANVAS_BACKEND must be svg or canvas");
const renderers = paired ? ["svg", "canvas"] : [renderer];
const canvasOutput = paired || renderer === "canvas" ? "phase2_canvas_2d_perf" : "canvas_perf_baseline";
const outputDirectory = canvasBaseline ? canvasOutput : "";
const artifacts = resolve(process.env.NGB_INTERACTION_ARTIFACTS || `${root}/dc_runs/${outputDirectory}/interaction-${Date.now()}`);
const runs = integer("NGB_INTERACTION_RUNS", 5, 1, 20);
const clicks = integer("NGB_INTERACTION_CLICKS", 20, 2, 100);
const gestureMs = integer("NGB_INTERACTION_GESTURE_MS", 3000, 500, 10000);
const provider = process.env.NGB_INTERACTION_PROVIDER || DEFAULT_LAYOUT_PROVIDER_ID;
const trace = process.env.NGB_INTERACTION_TRACE === "1";
const baseline = process.env.NGB_INTERACTION_BASELINE === "1";
const diagnosticCss = process.env.NGB_INTERACTION_DIAGNOSTIC_CSS || "";
const detailMode = process.env.NGB_INTERACTION_DETAIL_MODE || "product";
assert.ok(["product", "display", "visibility", "full"].includes(detailMode));
const defaultCases = canvasBaseline
  ? "netlist_1024,netlist_4096,mapped:datapath/dp_020_mapped.v,mapped:sop/sop_015_mapped.v"
  : "netlist_1024,netlist_4096,aig_256_standard,aig_1024_standard,aig_256_abc";
const cases = (process.env.NGB_INTERACTION_CASES || defaultCases).split(",");
const report = { measurementVersion: 2, browser: null, provider, runs, clicks, gestureMs, trace, detailMode, baseline, diagnosticCss, samples: [], errors: [], baselineViolations: [],
  measurement: "Real pointer/wheel input. Selection feedback/details measured at the second animation frame after pointerdown (presentation proxy, not exact pixel latency). Gesture frames exclude preparation and settlement. No CPU profiler attached." };
if (canvasBaseline) Object.assign(report, { measurementVersion: 5, canvasBaseline, paired, renderers, cases,
  os: { platform: platform(), release: release(), arch: arch() },
  loadAverageAtStart: loadavg(),
  warmupRuns: 1, viewMode: "whole", noCollapse: true,
  mountMeasurement: "Detached Whole presentation stage to completed render callback, in a fresh browser context per backend and round.",
  sceneIndexMeasurement: "Grid compilation plus binding on the UI. The Worker reports compilation time separately from mount time.",
  heapMeasurement: "Peak observed renderer JS heap sampled on animation frames; post-GC DOM and JS heap independently recorded." });
await mkdir(artifacts, { recursive: true });

try {
  await runBrowserTest(async ({ browser, url }) => {
    report.browser = await browser.version();
    if (canvasBaseline) {
      await runCanvasBaseline(browser, url);
      return;
    }
    for (const name of cases) {
      const input = await scenario(name);
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.addInitScript(installInteractionObserver);
      const cdp = await context.newCDPSession(page);
      await cdp.send("Performance.enable");
      try {
        // This legacy gesture probe samples actual SVG paths and transforms.
        // Auto uses Canvas on larger Whole graphs. The Canvas/paired sampler
        // above selects and verifies each requested backend independently.
        const sampleUrl = new URL(url);
        sampleUrl.searchParams.set("renderer", "svg");
        await page.goto(sampleUrl.href);
        await page.waitForFunction(() => document.querySelector("#schematicMount svg") && !/^(Layout|Rendering)/.test(document.querySelector("#statusBar").textContent));
        await load(page, input);
        if (diagnosticCss) await page.addStyleTag({ content: diagnosticCss });
        if (detailMode !== "product") await page.addStyleTag({ content:
          `.canvas:is(.is-panning,.is-view-interacting) .aig-node:not(.is-selected):not(:focus) .aig-node-label { display: ${detailMode === "display" ? "none" : "inline"} !important; visibility: ${detailMode === "visibility" ? "hidden" : "visible"} !important; }` });
        const geometry = await geometrySignature(page);
        const metadata = await page.evaluate(() => ({
          backend: "svg",
          nodes: document.querySelectorAll("#schematicMount .node, #schematicMount [data-aig-node]").length,
          edges: document.querySelectorAll("#schematicMount .edge, #schematicMount [data-aig-edge]").length,
          domElements: document.querySelectorAll("#schematicMount *").length,
          viewBox: document.querySelector("#schematicMount svg").getAttribute("viewBox"),
          viewport: { width: innerWidth, height: innerHeight, devicePixelRatio },
          canvas: { width: document.querySelector("#canvas").clientWidth, height: document.querySelector("#canvas").clientHeight },
          panels: { inspector: document.querySelector("#toggleInspectorButton").getAttribute("aria-expanded"), navigator: document.querySelector("#toggleNavigatorButton").getAttribute("aria-expanded") }
        }));
        assert.ok(metadata.nodes > 0);
        for (let run = -1; run < runs; run++) {
          await focusNeighborhood(page, input);
          const targets = await visibleTargets(page, input.aig);
          assert.ok(targets.length >= 2, `${name}: needs two visible, hittable nodes`);
          const selection = await measure(page, cdp, "select", async () => {
            for (let i = 0; i < clicks; i++) {
              const target = targets[i % targets.length];
              await page.mouse.click(target.x, target.y);
              await page.waitForFunction(({ count, id }) => {
                const latest = window.__interaction.samples.at(-1);
                return window.__interaction.samples.length >= count && latest.id === id;
              }, { count: i + 1, id: target.id });
            }
          });
          assert.equal(selection.selections.length, clicks);
          assert.ok(selection.selections.every((entry) => entry.highlighted && entry.details), "Selection and inspector must match every real click");
          const { zoom, pan } = await measureGestures(page, cdp);
          for (const sample of [selection, zoom, pan]) {
            assert.equal(sample.workerCalls, 0, "Interactions must not request automatic layout");
            assert.equal(sample.svgReplacements, 0, "Interactions must retain the SVG root");
            if (sample.kind !== "select" && sample.savesDuringGesture) {
              const violation = { name, run, kind: sample.kind, saves: sample.saves, maximumInputGapMs: sample.maximumInputGapMs };
              if (baseline) report.baselineViolations.push(violation);
              else assert.fail(`High-rate gestures must not persist state: ${JSON.stringify(violation)}`);
            }
          }
          assert.deepEqual(await geometrySignature(page), geometry, "Interactions preserve source geometry");
          assert.deepEqual(errors, []);
          if (run >= 0) {
            // Outside every timed operation: collect retained DOM/listener/heap
            // counts after GC so repeated rounds can reveal lifetime regressions.
            await cdp.send("HeapProfiler.collectGarbage");
            const memory = { ...await cdp.send("Memory.getDOMCounters"),
              heapBytes: (await cdp.send("Performance.getMetrics")).metrics.find(({ name }) => name === "JSHeapUsedSize")?.value };
            report.samples.push({ name, run, ...metadata, sourceSha256: createHash("sha256").update(input.text).digest("hex"),
              viewStyle: input.style || null, memory, selection, zoom, pan });
            await writeFile(`${artifacts}/report.json`, JSON.stringify(report, null, 2));
            console.log(JSON.stringify({ name, run, selectionP95: selection.feedbackMs.p95, zoomP95: zoom.framesMs.p95, panP95: pan.framesMs.p95 }));
          }
        }
      } catch (error) {
        report.errors.push({ name, message: error.message, pageErrors: errors, status: await page.locator("#statusBar").textContent().catch(() => "unavailable") });
        await page.screenshot({ path: `${artifacts}/failure-${name.replaceAll(/[^a-z0-9_-]/gi, "_")}.png` }).catch(() => {});
        throw error;
      } finally { await context.close(); }
    }
  }, { root, chromium, executablePath: process.env.NGB_CHROME,
    browserArgs: canvasBaseline ? ["--enable-precise-memory-info"] : [] });
  report.status = report.baselineViolations.length ? "baseline-with-violations" : "passed";
} catch (error) { report.status = "failed"; report.failure = error.stack; process.exitCode = 1; }
finally {
  if (canvasBaseline) {
    report.loadAverageAtEnd = loadavg();
    report.summary = summarizeCanvasResults();
  }
  await writeFile(`${artifacts}/report.json`, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ status: report.status, artifacts }));
}

async function runCanvasBaseline(browser, url) {
  const failures = [];
  for (const name of cases) {
    const input = await scenario(name);
    assert.ok(!input.aig, "Canvas baseline cases must use Netlist inputs");
    const sourceSha256 = createHash("sha256").update(input.text).digest("hex");
    rounds: for (let run = -1; run < runs; run++) {
      const order = paired && run % 2 !== 0 ? [...renderers].reverse() : renderers;
      for (const requestedBackend of order) {
        const failure = await runBaselineRound({ browser, url, input, name, run, requestedBackend, sourceSha256 });
        if (failure) { failures.push(failure); break rounds; }
      }
      if (paired && run >= 0) {
        const [first, second] = report.samples.slice(-2);
        if (first.selection.target !== second.selection.target || first.netSelection.target !== second.netSelection.target) {
          const error = new Error(`Paired node or net target changed in ${name}`);
          first.status = second.status = "FAILED";
          const failure = sanitizeLogDetails({ name, run, status: "FAILED", phase: "selection", provider,
            operation: "benchmark.canvas-baseline", code: "benchmark.canvas-pair-target-mismatch", error,
            targets: [first, second].map(sample => ({ backend: sample.backend,
              node: sample.selection.target, net: sample.netSelection.target })) });
          report.errors.push(failure);
          console.error(JSON.stringify(failure));
          failures.push(error);
          break rounds;
        }
      }
    }
  }
  if (failures.length) throw new AggregateError(failures, `${failures.length} canvas benchmark case(s) failed`);
}

async function runBaselineRound({ browser, url, input, name, run, requestedBackend, sourceSha256 }) {
  console.log(JSON.stringify({ name, run, requestedBackend, status: "RUNNING" }));
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const pageErrors = [];
  let phase = "startup", readProbeFailure;
  page.on("pageerror", (error) => pageErrors.push(error));
  page.on("requestfailed", (request) => {
    if (request.url().endsWith("/src/app/workspace_render_controller.js")) {
      pageErrors.push(new Error(`Mount instrumentation failed: ${request.failure()?.errorText}`));
    }
  });
  try {
    readProbeFailure = await installCanvasBaselineObserver(page);
    await page.addInitScript(installInteractionObserver);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Performance.enable");
    const sampleUrl = new URL(url);
    sampleUrl.searchParams.set("renderer", requestedBackend);
    await page.goto(sampleUrl.href);
    await page.locator("#schematicMount > :is(svg,.schematic-canvas-host)").waitFor();
    await selectLayoutProvider(page);
    phase = "mount";
    const mount = await measureWholeMount(page, input);
    assert.equal(mount.provider, provider);
    assert.equal(mount.backend, requestedBackend);
    assert.ok(mount.mountMs >= 0 && mount.nodeCount > 0 && mount.edgeCount > 0);
    if (mount.backend === "canvas") {
      assert.ok(mount.domElements <= 8, "Canvas DOM size must stay bounded");
      await connectCanvasBenchmarkHost(page);
    }
    if (paired) mount.autoBackend = await page.evaluate(async () => {
      const { resolveRenderBackend } = await import("/src/render/render_backend_policy.js");
      return resolveRenderBackend(window.__canvasBaseline.readGraph(), "auto");
    });
    if (paired) assert.equal(mount.autoBackend, mount.nodeCount > 2000 || mount.wireSegments > 15000 ? "canvas" : "svg");
    phase = "selection";
    const selection = await measureCanvasSelection(page, cdp, input, "node", mount.backend);
    const netSelection = await measureCanvasSelection(page, cdp, input, "net", mount.backend);
    phase = "gesture";
    const { zoom, pan } = await measureGestures(page, cdp);
    for (const sample of [selection, netSelection, zoom, pan]) {
      assert.equal(sample.workerCalls, 0, "Canvas input must not run automatic layout");
      assert.equal(sample.svgReplacements, 0, "Canvas input must retain the mounted Whole graph");
    }
    assert.ok(zoom.framesMs.count && pan.framesMs.count, "Canvas gestures must provide frame samples");
    for (const sample of [zoom, pan]) {
      assert.equal(sample.savesDuringGesture, 0, "Canvas gesture must not save while active");
      assert.ok(sample.recoveries.length > 0, "Canvas gesture must provide recovery time");
    }
    phase = "memory";
    const heapPeakBytes = await page.evaluate(() => window.__interaction.heapPeakBytes);
    assert.ok(heapPeakBytes > 0, "Chromium JS heap peak is required");
    if (mount.backend === "canvas") {
      phase = "scene-hit-audit";
      Object.assign(mount, await measureCanvasHitIndex(page));
      assert.ok(Number.isFinite(mount.sceneIndexMs), "Canvas hit index construction time is required");
      phase = "memory";
    }
    await cdp.send("HeapProfiler.collectGarbage");
    const memory = { ...await cdp.send("Memory.getDOMCounters"), heapPeakBytes,
      heapBytes: (await cdp.send("Performance.getMetrics")).metrics.find(({ name }) => name === "JSHeapUsedSize")?.value };
    if (pageErrors.length) throw new AggregateError(pageErrors, "Page reported errors");
    if (run >= 0) {
      report.samples.push({ name, run, status: "PASSED", sourceSha256, ...mount, memory, selection, netSelection, zoom, pan });
      await writeFile(`${artifacts}/report.json`, JSON.stringify(report, null, 2));
    }
    console.log(JSON.stringify({ name, run, backend: mount.backend, mountMs: mount.mountMs,
      nodeP95: selection.feedbackMs.p95, netP95: netSelection.feedbackMs.p95, zoomP95: zoom.framesMs.p95, panP95: pan.framesMs.p95 }));
  } catch (error) {
    const cause = readProbeFailure?.() || error;
    const failure = sanitizeLogDetails({ name, run, requestedBackend, status: "FAILED", phase, provider,
      operation: "benchmark.canvas-baseline", code: `benchmark.canvas-${phase}-failed`, error: cause,
      pageErrors, workbenchStatus: await page.locator("#statusBar").textContent({ timeout: 1000 }).catch(() => null) });
    report.errors.push(failure);
    console.error(JSON.stringify(failure));
    await page.screenshot({ path: `${artifacts}/failure-${requestedBackend}-${input.name}.png`, timeout: 5000 }).catch(() => {});
    return cause;
  } finally { await context.close(); }
}

function summarizeCanvasResults() {
  return cases.map(name => ({ name, backends: renderers.map(backend => {
    const samples = report.samples.filter(sample => sample.name === name && sample.backend === backend && sample.status === "PASSED");
    const selection = key => stats(samples.flatMap(sample => sample[key].selections.map(click => click.ms)));
    const gesture = key => ({ framesMs: stats(samples.flatMap(sample => sample[key].frames)),
      recoveryMs: stats(samples.flatMap(sample => sample[key].recoveries.map(item => item.fromLastInputMs))),
      maximumBlockingMs: Math.max(0, ...samples.map(sample => sample[key].blockingMs)) });
    const hitAudits = samples.map(sample => sample.sceneHitAudit).filter(Boolean);
    return { backend, validRuns: samples.length, mountMs: stats(samples.map(sample => sample.mountMs)),
      sceneIndexMs: stats(samples.map(sample => sample.sceneIndexMs).filter(Number.isFinite)),
      maximumIndexHitMs: hitAudits.length ? Math.max(...hitAudits.map(audit => audit.maximumHitMs)) : null,
      p95IndexHitMsByRound: hitAudits.map(audit => audit.p95HitMs),
      nodeSelectionMs: selection("selection"), netSelectionMs: selection("netSelection"), pan: gesture("pan"), zoom: gesture("zoom"),
      peakHeapBytes: Math.max(0, ...samples.map(sample => sample.memory.heapPeakBytes)),
      peakDomElements: Math.max(0, ...samples.map(sample => sample.domElements)) };
  }) }));
}

async function measureCanvasSelection(page, cdp, input, kind, backend) {
  const target = await focusWholeCanvasTarget(page, input, kind, backend);
  const blank = await blankPoint(page);
  const selection = await measure(page, cdp, kind === "node" ? "select" : "select-net", async () => {
    for (let i = 0; i < clicks; i++) {
      await page.mouse.click(blank.x, blank.y);
      await page.waitForFunction(() => !document.querySelector("[data-inspector-summary]"), null, { timeout: 10000 });
      await page.mouse.click(target.x, target.y);
      await page.waitForFunction(({ count, id }) => {
        const samples = window.__interaction.samples;
        return samples.length >= count && samples.at(-1).id === id;
      }, { count: i + 1, id: target.id }, { timeout: 10000 });
    }
  });
  assert.equal(selection.selections.length, clicks);
  assert.ok(selection.selections.every(({ highlighted, details }) => highlighted && details),
    `${kind} click must select the target in the canvas and inspector`);
  return { ...selection, target: target.id, segments: target.segments };
}

async function measureGestures(page, cdp) {
  await page.locator("#fitButton").click();
  await page.waitForTimeout(250);
  const blank = await blankPoint(page);
  const zoom = await measure(page, cdp, "zoom", async () => {
    await page.mouse.move(blank.x, blank.y);
    const started = performance.now();
    let i = 0;
    while (performance.now() - started < gestureMs) {
      // Keep the same bounded reading scale; do not zoom most geometry away.
      await page.mouse.wheel(0, i++ % 12 < 6 ? -40 : 40);
      await page.waitForTimeout(20);
    }
  });
  assert.ok(zoom.transformChanges > 0, "Wheel must update the actual viewport");
  assert.equal(zoom.workerCalls, 0);
  await page.locator("#fitButton").click();
  await page.waitForTimeout(250);
  const origin = await blankPoint(page);
  const beforePan = await transform(page);
  const pan = await measure(page, cdp, "pan", async () => {
    await page.mouse.move(origin.x, origin.y);
    await page.mouse.down();
    const started = performance.now();
    let i = 0;
    while (performance.now() - started < gestureMs) {
      const dx = 35 + 25 * Math.sin(i++ / 8);
      await page.mouse.move(origin.x + dx, origin.y + 12);
      await page.waitForTimeout(16);
    }
    await page.mouse.up();
  });
  assert.notEqual(await transform(page), beforePan, "Pan must move the actual viewport");
  return { zoom, pan };
}

async function measure(page, cdp, kind, action) {
  const finishTrace = trace ? await startInteractionTrace(cdp, `${artifacts}/${kind}-${Date.now()}.json`) : null;
  const before = new Map((await cdp.send("Performance.getMetrics")).metrics.map(({ name, value }) => [name, value]));
  await page.evaluate((kind) => window.__interaction.begin(kind), kind);
  const start = performance.now();
  await action();
  if (kind === "zoom" || kind === "pan") await page.waitForFunction(() => window.__interaction.recoveryComplete &&
    !document.querySelector("#canvas").matches(".is-panning,.is-view-interacting"), null, { timeout: 10000 });
  await page.waitForTimeout(350);
  const observed = await page.evaluate(() => window.__interaction.end());
  const metrics = Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics
    .filter(({ name }) => /^(Layout|RecalcStyle|Script|Task)(Duration|Count)$/.test(name))
    .map(({ name, value }) => [name, value - before.get(name)]));
  const phases = await finishTrace?.();
  return { kind, ...observed, roundTripMs: performance.now() - start, metrics, phases,
    feedbackMs: stats(observed.selections.map((entry) => entry.ms)), framesMs: stats(observed.frames),
    recoveryMs: stats(observed.recoveries.map((entry) => entry.fromLastInputMs)),
    slowFrames: observed.frames.filter((ms) => ms > 34).length,
    blockingMs: observed.longTasks.reduce((sum, task) => sum + Math.max(0, task.duration - 50), 0) };
}

async function load(page, input) {
  await page.locator(input.aig ? "#aigFileInput" : "#fileInput").setInputFiles({ name: input.name, mimeType: "text/plain", buffer: Buffer.from(input.text) });
  await page.waitForFunction((name) => document.querySelector("#statusBar").textContent.includes(`Loaded ${name}`), input.name, { timeout: 60000 });
  if (input.aig) {
    const style = page.locator('[data-domain-policy="viewStyle"]');
    if (await style.inputValue() !== input.style) {
      await style.selectOption(input.style);
      await page.waitForFunction((id) => JSON.parse(sessionStorage.getItem("ngb.domain-workspace.v1"))?.presentationPolicy?.viewStyle === id, input.style, { timeout: 30000 });
    }
  } else {
    await selectLayoutProvider(page);
    await page.locator("#wholeViewButton").click();
    await page.waitForFunction(() => document.querySelector("#schematicMount .node") && /^Ready/.test(document.querySelector("#statusBar").textContent), null, { timeout: 90000 });
  }
  await page.waitForTimeout(300);
}

async function selectLayoutProvider(page) {
  const select = page.locator("#layoutProviderSelect");
  if (await select.inputValue() !== provider) {
    await page.locator("#settingsMenu > summary").click();
    await page.locator("#layoutMenu > summary").click();
    await select.selectOption(provider);
    await page.keyboard.press("Escape");
  }
  assert.equal(await select.inputValue(), provider);
}

async function focusNeighborhood(page, input) {
  await page.locator("#fitButton").click();
  const label = input.label || await page.locator('#schematicMount .node[data-kind="cell"]').first().getAttribute("data-label");
  await page.locator("#searchInput").fill(label);
  let results = page.locator(".search-result").filter({ has: page.locator(".search-result-kind", { hasText: input.aig ? /^and$/i : /^instance$/i }) });
  // AIG search includes source names, while the displayed AND label is canonical.
  if (!input.aig) results = results.filter({ has: page.locator(".search-result-label", { hasText: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }) });
  const row = results.first();
  await row.locator("[data-search-index]").click();
  if (!input.aig) await page.locator("#focusSelectedButton").click();
  await page.waitForTimeout(250);
}

async function visibleTargets(page, aig) {
  return page.evaluate((aig) => {
    const canvas = document.querySelector("#canvas").getBoundingClientRect();
    return [...document.querySelectorAll(aig ? "#schematicMount [data-aig-node]" : "#schematicMount .node")].flatMap((node) => {
      const box = (node.querySelector(aig ? ".aig-node-shape" : ".node-shape") || node).getBoundingClientRect();
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      if (box.width < 5 || x < canvas.x + 10 || x > canvas.right - 10 || y < canvas.y + 10 || y > canvas.bottom - 10) return [];
      const hit = document.elementFromPoint(x, y)?.closest(aig ? "[data-aig-node]" : "[data-node-id]");
      return hit === node ? [{ x, y, id: aig ? node.dataset.aigNode : node.dataset.nodeId }] : [];
    }).slice(0, 4);
  }, aig);
}

async function blankPoint(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector("#canvas"), box = canvas.getBoundingClientRect();
    const host = window.__canvasBaseline?.readViewportHost?.();
    for (const dx of [20, 70, 140]) for (const dy of [20, 70, 140]) {
      const x = box.x + dx, y = box.y + dy, hit = document.elementFromPoint(x, y);
      if (canvas.contains(hit) && !host?.hitTest(x, y) && !hit.closest("[data-node-id], [data-edge-id], [data-domain-object]")) return { x, y };
    }
    throw new Error("No blank pan origin found");
  });
}

function transform(page) {
  return page.evaluate(() => {
    const host = window.__canvasBaseline?.readViewportHost?.();
    return host ? JSON.stringify(host.getTransform()) : document.querySelector("#schematicMount .schematic-content")?.getAttribute("transform");
  });
}
function geometrySignature(page) { return page.locator("#schematicMount svg").evaluate((svg) => [...svg.querySelectorAll("[d], [points], [x], [y], [cx]")]
  .map((node) => [node.tagName, ...["d", "points", "x", "y", "cx", "cy", "width", "height"].map((name) => node.getAttribute(name))])); }
function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return { count: sorted.length, p50: sorted[Math.floor(sorted.length / 2)] ?? null, p95: sorted[Math.ceil(sorted.length * .95) - 1] ?? null, max: sorted.at(-1) ?? null };
}
function integer(name, fallback, min, max) { const value = Number(process.env[name] || fallback); assert.ok(Number.isInteger(value) && value >= min && value <= max, name); return value; }
async function scenario(name) {
  if (name.startsWith("mapped:")) {
    const path = name.slice(7);
    assert.match(path, /^(datapath|equal|sop)\/[a-z0-9_]+_mapped\.v$/);
    return { name: path.split("/").at(-1), text: await readFile(`${root}/tests/fixtures/mapped/${path}`, "utf8") };
  }
  const match = /^(netlist|aig)_(\d+)(?:_(standard|abc))?$/.exec(name);
  assert.ok(match, `Unknown case ${name}`);
  const size = Number(match[2]); assert.ok(size >= 2 && size <= 8192);
  if (canvasBaseline && match[1] === "netlist") {
    const fanout = Math.min(32, Math.floor(size / 2));
    const chain = size - fanout;
    return { name: `${name}.v`, label: `u_${Math.floor(chain / 2)}`, fanoutNet: "fanout",
      text: `module benchmark(a,fanout,z,taps); input a,fanout; output z; output [${fanout - 1}:0] taps;\n` +
        `wire ${Array.from({ length: chain - 1 }, (_, i) => `n${i}`).join(",")};\n` +
        Array.from({ length: chain }, (_, i) => `BUF_X1 u_${i} (.A(${i ? `n${i - 1}` : "a"}), .Z(${i === chain - 1 ? "z" : `n${i}`}));`).join("\n") + "\n" +
        Array.from({ length: fanout }, (_, i) => `BUF_X1 tap_${i} (.A(fanout), .Z(taps[${i}]));`).join("\n") + "\nendmodule\n" };
  }
  if (match[1] === "netlist") return { name: `${name}.v`, label: `u_${Math.floor(size / 2)}`,
    text: `module benchmark(a,z); input a; output z; wire ${Array.from({ length: size - 1 }, (_, i) => `n${i}`).join(",")};\n` +
      Array.from({ length: size }, (_, i) => `BUF_X1 u_${i} (.A(${i ? `n${i - 1}` : "a"}), .Z(${i === size - 1 ? "z" : `n${i}`}));`).join("\n") + "\nendmodule" };
  return { aig: true, style: match[3] || DEFAULT_AIG_VIEW_STYLE, name: `${name}.blif`, label: `g${Math.floor(size / 2)}`,
    text: `.model benchmark\n.inputs a b\n.outputs ${Array.from({ length: size }, (_, i) => `g${i}`).join(" ")}\n` +
      Array.from({ length: size }, (_, i) => `.names a b g${i}\n11 1`).join("\n") + "\n.end\n" };
}
