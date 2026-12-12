import assert from "node:assert/strict";
import { measureDisplaySceneHits } from "./display_scene_hit_probes.mjs";

// Measure the real workspace boundaries without adding production hooks or
// counting layout, import, or the test runner's polling delay as render time.
export async function installCanvasBaselineObserver(page) {
  let failure;
  async function observeModule(path, edit) {
    await page.context().route(`**/src/${path}`, async (route) => {
      try {
        const response = await route.fetch();
        await route.fulfill({ response, body: edit(await response.text()) });
      } catch (error) {
        failure = error;
        await route.abort().catch(() => {});
      }
    });
  }
  await observeModule("app/workspace_render_controller.js", (body) => {
    const start = "function commitCurrentGraph(autoGraph, graph, options = {}) {";
    const finish = "onRendered?.(graph);";
    for (const landmark of [start, finish]) requireLandmark(body, landmark);
    return body.replace(start, `${start}
      const mountProbe = state.viewMode === 'whole' ? window.__canvasBaseline : null;
      if (mountProbe) {
        mountProbe.started = performance.now();
        mountProbe.provider = graph.layoutProvider;
        mountProbe.nodeCount = graph.nodes.length;
        mountProbe.edgeCount = graph.edges.length;
        mountProbe.viewMode = state.viewMode;
        mountProbe.readGraph = () => graph;
        mountProbe.readDisplayScene = () => options.scene?.readDisplayScene?.();
      }`).replace(finish, `
      if (mountProbe?.started && window.__canvasBaseline === mountProbe) mountProbe.completed = performance.now();
      ${finish}`);
  });
  // Both renderers now prepare detached candidates. The graph commit
  // callback alone would omit the entire progressive draw on both sides.
  await observeModule("app/workspace_presentation.js", (body) => {
    const start = "function stage(sides, isCurrent, onError, options = {}) {";
    requireLandmark(body, start);
    return body.replace(start, `${start}
      if (sides[0]?.target.id === 'schematicMount' && window.__canvasBaseline &&
          (sides[0].workspace.graph.view?.mode || 'whole') === 'whole') {
        window.__canvasBaseline.presentationStarted = performance.now();
      }`);
  });
  await observeModule("render/scene_spatial_index.js", body => {
    const fill = "if (!indexByScene.has(scene)) indexByScene.set(scene, createSceneSpatialIndex(scene));";
    const compile = "export function compileSceneSpatialGeometry(scene) {";
    const geometry = "return { grids, sceneBox, base };";
    const bind = "indexByScene.set(scene, makeSceneIndex(scene, geometry));";
    for (const landmark of [fill, compile, geometry, bind]) requireLandmark(body, landmark);
    // The grid now crosses the Worker boundary by value. Pass a duration
    // with that exact grid to avoid mixing clocks or counting message delay.
    const patched = body.replace(fill, `if (!indexByScene.has(scene)) {
      const started = performance.now();
      indexByScene.set(scene, createSceneSpatialIndex(scene));
      const probe = globalThis.__canvasBaseline;
      if (probe && !Number.isFinite(probe.sceneIndexMs)) probe.sceneIndexMs = performance.now() - started;
    }`).replace(compile, compile + " const benchmarkStarted = performance.now();")
      .replace(geometry, "return { grids, sceneBox, base, compileMs: performance.now() - benchmarkStarted };")
      .replace(bind, `
      const started = performance.now();
      ${bind}
      const probe = globalThis.__canvasBaseline;
      if (probe && scene.nodes.length) {
        probe.sceneIndexBindMs = performance.now() - started;
        probe.sceneIndexCompileMs = geometry.compileMs;
        probe.sceneIndexMs = probe.sceneIndexBindMs + probe.sceneIndexCompileMs;
      }`);
    return `${patched}\nexport const measureSceneHitsForBenchmark = ${measureDisplaySceneHits.toString()};\n`;
  });
  return () => failure;
}

function requireLandmark(body, landmark) {
  assert.equal(body.split(landmark).length, 2, `Canvas benchmark requires a unique render boundary: ${landmark}`);
}

async function canvasMountSample(page) {
  return page.evaluate(() => {
    const { started, completed, presentationStarted, provider, nodeCount, edgeCount, viewMode,
      readGraph, sceneIndexMs } = window.__canvasBaseline;
    const mount = document.querySelector("#schematicMount");
    const canvas = document.querySelector("#canvas");
    const graph = readGraph();
    const wireSegments = graph.wireRoutes?.length
      ? graph.wireRoutes.reduce((sum, route) => sum + (route.segments?.length || 0), 0)
      : graph.edges.reduce((sum, edge) => sum + Math.max(0, (edge.points?.length || 0) - 1), 0);
    const backend = mount.__ngbViewportInspect?.().backend ?? (mount.querySelector("svg") ? "svg" : null);
    return { provider, nodeCount, edgeCount, viewMode, wireSegments, backend, sceneIndexMs,
      mountMs: completed - Math.min(presentationStarted ?? started, started),
      domElements: mount.querySelectorAll("*").length,
      viewport: { width: innerWidth, height: innerHeight, devicePixelRatio },
      canvas: { width: canvas.clientWidth, height: canvas.clientHeight } };
  });
}

export async function connectCanvasBenchmarkHost(page) {
  await page.evaluate(async () => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    window.__canvasBaseline.readViewportHost = () => getViewportHost(document.querySelector("#schematicMount"));
  });
}

export async function measureCanvasHitIndex(page) {
  return page.evaluate(async () => {
    const { getSceneSpatialIndex, measureSceneHitsForBenchmark } = await import("/src/render/scene_spatial_index.js");
    const probe = window.__canvasBaseline, scene = probe.readDisplayScene();
    const sceneHitAudit = measureSceneHitsForBenchmark(scene, getSceneSpatialIndex(scene));
    return { sceneIndexMs: probe.sceneIndexMs, sceneHitAudit,
      sceneIndexCompileMs: probe.sceneIndexCompileMs, sceneIndexBindMs: probe.sceneIndexBindMs };
  });
}

export async function measureWholeMount(page, input) {
  await page.evaluate(() => { window.__canvasBaseline = {}; });
  await page.locator("#fileInput").setInputFiles({ name: input.name, mimeType: "text/plain", buffer: Buffer.from(input.text) });
  await page.waitForFunction((name) => document.querySelector("#statusBar").textContent.includes(`Loaded ${name}`), input.name, { timeout: 60000 });
  if (!await page.evaluate(() => Number.isFinite(window.__canvasBaseline.started))) await page.locator("#wholeViewButton").click();
  await page.waitForFunction(() => Number.isFinite(window.__canvasBaseline.completed), null, { timeout: 90000 });
  return canvasMountSample(page);
}

export async function focusWholeCanvasTarget(page, input, kind, backend) {
  const label = kind === "node" ? input.label || await benchmarkCellLabel(page, backend)
    : input.fanoutNet || await mostConnectedNet(page, backend);
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  await page.locator("#searchInput").fill(label);
  const result = page.locator(".search-result")
    .filter({ has: page.locator(".search-result-kind", { hasText: kind === "node" ? /^instance$/i : /^net$/i }) })
    .filter({ has: page.locator(".search-result-label", { hasText: new RegExp(`^${escaped}$`) }) });
  await result.first().locator("[data-search-index]").click({ timeout: 10000 });
  await page.waitForTimeout(250);

  const target = backend === "canvas" ? await readCanvasTarget(page, kind, label) : await page.evaluate(({ kind, label }) => {
    const mount = document.querySelector("#schematicMount");
    const box = document.querySelector("#canvas").getBoundingClientRect();
    const inside = (x, y) => x > box.left + 5 && x < box.right - 5 && y > box.top + 5 && y < box.bottom - 5;
    if (kind === "node") {
      const node = mount.querySelector(`.node[data-label="${CSS.escape(label)}"]`);
      const shape = node?.querySelector(".node-shape") || node;
      const rect = shape?.getBoundingClientRect();
      if (!rect) return null;
      const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
      return inside(x, y) && document.elementFromPoint(x, y)?.closest(".node") === node ? { x, y, id: node.dataset.nodeId } : null;
    }
    const edges = [...mount.querySelectorAll(`.edge[data-net="${CSS.escape(label)}"]`)];
    for (const edge of edges) {
      const path = edge.querySelector(".wire-hit-area"), matrix = path?.getScreenCTM();
      if (!matrix) continue;
      const length = path.getTotalLength();
      for (const fraction of [0.5, 0.25, 0.75]) {
        const { x, y } = path.getPointAtLength(length * fraction).matrixTransform(matrix);
        if (!inside(x, y)) continue;
        const hit = document.elementFromPoint(x, y);
        if (hit?.closest(".edge") !== edge || hit.closest("[data-wire-hit-net]")) continue;
        return { x, y, id: label, segments: edges.length };
      }
    }
    return null;
  }, { kind, label });
  assert.ok(target, `Whole canvas has no hittable ${kind} target for ${label}`);
  if (kind === "net") assert.ok(target.segments > 1, `Expected a multi-segment net: ${label}`);
  return target;
}

function benchmarkCellLabel(page, backend) {
  if (backend !== "canvas") return page.locator('#schematicMount .node[data-kind="cell"]').first().getAttribute("data-label");
  return page.evaluate(() => window.__canvasBaseline.readDisplayScene()?.nodes.find(node => node.kind === "cell")?.label);
}

function mostConnectedNet(page, backend) {
  return page.evaluate((backend) => {
    const nets = new Map();
    function count(net, edgeIds) {
      if (!net || !edgeIds?.length) return;
      if (!nets.has(net)) nets.set(net, { logical: new Set(), segments: 0 });
      const entry = nets.get(net);
      entry.segments++;
      for (const id of edgeIds) entry.logical.add(id);
    }
    if (backend === "canvas") {
      for (const wire of window.__canvasBaseline.readDisplayScene().wireItems) count(wire.selectionNet ?? wire.net, wire.logicalEdgeIds);
    } else {
      for (const { dataset: { net, edgeIds } } of document.querySelectorAll("#schematicMount .edge[data-net][data-edge-ids]")) {
        count(net, edgeIds.split(","));
      }
    }
    const [net] = [...nets].filter(([, entry]) => entry.segments > 1)
      .sort(([a, x], [b, y]) => y.logical.size - x.logical.size || a.localeCompare(b))[0] || [];
    if (!net) throw new Error("Whole canvas does not contain a multi-segment net");
    return net;
  }, backend);
}

function readCanvasTarget(page, kind, label) {
  return page.evaluate(({ kind, label }) => {
    const probe = window.__canvasBaseline;
    const scene = probe.readDisplayScene(), host = probe.readViewportHost();
    const box = document.querySelector("#canvas").getBoundingClientRect();
    const inViewport = ({ x, y }) => x > box.left + 5 && x < box.right - 5 && y > box.top + 5 && y < box.bottom - 5;
    if (kind === "node") {
      const node = scene.nodes.find(node => node.kind === "cell" && node.label === label);
      if (!node) return null;
      for (const fraction of [0.5, 0.35, 0.65]) {
        const point = host.sceneToScreen(node.x + node.width * fraction, node.y + node.height * 0.5);
        if (point && inViewport(point) && host.hitTest(point.x, point.y)?.nodeId === node.id) return { ...point, id: node.id };
      }
      return null;
    }
    const segments = scene.indexes.wireItemsByNet.get(label) || [];
    for (const wire of segments) {
      for (let i = 1; i < wire.points.length; i++) {
        const start = wire.points[i - 1], end = wire.points[i];
        for (const fraction of [0.5, 0.25, 0.75]) {
          const point = host.sceneToScreen(start.x + (end.x - start.x) * fraction, start.y + (end.y - start.y) * fraction);
          if (!point || !inViewport(point)) continue;
          const hit = host.hitTest(point.x, point.y);
          if (hit?.kind === "wire" && hit.netName === label) return { ...point, id: label, segments: segments.length };
        }
      }
    }
    return null;
  }, { kind, label });
}
