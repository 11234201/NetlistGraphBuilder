import assert from "node:assert/strict";

// Measure the real workspace boundaries without adding production hooks or
// counting layout, import, or the test runner's polling delay as render time.
export async function installCanvasBaselineObserver(page) {
  let failure;
  await page.route("**/src/app/workspace_render_controller.js", async (route) => {
    try {
      const response = await route.fetch();
      const body = await response.text();
      const start = "function commitCurrentGraph(autoGraph, graph, options = {}) {";
      const finish = "onRendered?.(graph);";
      for (const landmark of [start, finish]) {
        assert.equal(body.split(landmark).length, 2, `Canvas benchmark requires a unique render boundary: ${landmark}`);
      }
      await route.fulfill({ response, body: body.replace(start, `${start}
      const mountProbe = state.viewMode === 'whole' ? window.__canvasBaseline : null;
      if (mountProbe) {
        mountProbe.started = performance.now();
        mountProbe.provider = graph.layoutProvider;
        mountProbe.nodeCount = graph.nodes.length;
        mountProbe.edgeCount = graph.edges.length;
        mountProbe.viewMode = state.viewMode;
      }`).replace(finish, `
      if (mountProbe?.started && window.__canvasBaseline === mountProbe) mountProbe.completed = performance.now();
      ${finish}`) });
    } catch (error) {
      failure = error;
      await route.abort().catch(() => {});
    }
  });
  return () => failure;
}

export async function canvasMountSample(page) {
  return page.evaluate(() => {
    const { started, completed, ...graph } = window.__canvasBaseline;
    const mount = document.querySelector("#schematicMount");
    const canvas = document.querySelector("#canvas");
    return { ...graph, mountMs: completed - started,
      domElements: mount.querySelectorAll("*").length,
      viewport: { width: innerWidth, height: innerHeight, devicePixelRatio },
      canvas: { width: canvas.clientWidth, height: canvas.clientHeight } };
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

export async function focusWholeCanvasTarget(page, input, kind) {
  const label = kind === "node" ? input.label || await page.locator('#schematicMount .node[data-kind="cell"]').first().getAttribute("data-label")
    : input.fanoutNet || await mostConnectedNet(page);
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  await page.locator("#searchInput").fill(label);
  const result = page.locator(".search-result")
    .filter({ has: page.locator(".search-result-kind", { hasText: kind === "node" ? /^instance$/i : /^net$/i }) })
    .filter({ has: page.locator(".search-result-label", { hasText: new RegExp(`^${escaped}$`) }) });
  await result.first().locator("[data-search-index]").click({ timeout: 10000 });
  await page.waitForTimeout(250);

  const target = await page.evaluate(({ kind, label }) => {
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

function mostConnectedNet(page) {
  return page.evaluate(() => {
    const nets = new Map();
    for (const { dataset: { net, edgeIds } } of document.querySelectorAll("#schematicMount .edge[data-net][data-edge-ids]")) {
      if (!net || !edgeIds) continue;
      if (!nets.has(net)) nets.set(net, { logical: new Set(), segments: 0 });
      const entry = nets.get(net);
      entry.segments++;
      for (const id of edgeIds.split(",")) entry.logical.add(id);
    }
    const [net] = [...nets].filter(([, entry]) => entry.segments > 1)
      .sort(([a, x], [b, y]) => y.logical.size - x.logical.size || a.localeCompare(b))[0] || [];
    if (!net) throw new Error("Whole canvas does not contain a multi-segment net");
    return net;
  });
}
