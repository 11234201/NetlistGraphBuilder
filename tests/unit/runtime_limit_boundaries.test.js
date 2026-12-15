import assert from "node:assert/strict";
import test from "node:test";
import { analyzeFocusedNeighborhood } from "../../src/analysis/graphCone.js";
import {
  applyWorkspaceGraphTransforms, selectWorkspaceGraphView, shouldUseSearchFirst
} from "../../src/domains/netlist/netlist_graph_projection.js";
import { installWorkspaceComputeWorker } from "../../src/domains/netlist/workspace_compute_worker.js";
import { DEFAULT_FOCUSED_VIEW_POLICY, normalizeFocusedRootIds } from "../../src/foundation/view_policy.js";
import { createWorkerMessageReader } from "../../src/foundation/worker_reply_chunks.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { createProviderClient } from "../../src/platform/provider_client.js";
import { createCanvasRenderer } from "../../src/render/canvas/canvas_renderer.js";
import { createCanvasViewportHost } from "../../src/render/canvas/canvas_viewport_host.js";
import { createDisplayScene } from "../../src/render/display_scene.js";
import { renderSvgSceneIntoMount } from "../../src/render/progressiveSvgRenderer.js";
import { resolveRenderBackend } from "../../src/render/render_backend_policy.js";
import { SVG_SCENE_CONTRACT, svgElement } from "../../src/render/svg_scene_renderer.js";
import { createProviderProxy } from "../../tools/provider_proxy.mjs";

function fanout(count) {
  const targets = Array.from({ length: count }, (_, i) => ({ id: "n" + i, kind: "cell" }));
  return {
    nodes: [{ id: "src", kind: "input" }, ...targets],
    edges: targets.map(({ id }) => ({ id: "e" + id, source: "src", target: id, net: "shared" }))
  };
}

test("Search-first uses hydrated node or cell counts and leaves manual Whole available", () => {
  for (const n of [499, 500, 501]) {
    const graph = fanout(n - 1);
    assert.equal(shouldUseSearchFirst({ cells: graph.nodes }), n > 500);
    assert.equal(shouldUseSearchFirst({ ...graph, cells: Array(600) }), n > 500);
    assert.equal(selectWorkspaceGraphView(graph, { viewMode: "whole" }), graph);
  }
  assert.equal(shouldUseSearchFirst({ providerBinding: {}, hydrated: false, cells: [] }), true);
  assert.equal(shouldUseSearchFirst({ providerBinding: {}, hydrated: true, cells: [] }), false);
});

test("Focused budgets count distinct roots, visible nodes including the seed and per-layer frontier separately", () => {
  for (const delta of [-1, 0, 1]) {
    const roots = fanout(32 + delta).nodes.slice(1).map(node => node.id);
    const expected = [...roots].sort((a, b) => a.localeCompare(b)).slice(0, 32);
    assert.deepEqual(normalizeFocusedRootIds([...roots.reverse(), "n0"]), expected);
    for (const [branches, policy] of [[511 + delta, DEFAULT_FOCUSED_VIEW_POLICY],
      [1024 + delta, { ...DEFAULT_FOCUSED_VIEW_POLICY, maximumVisibleNodes: 2048 }]]) {
      const graph = fanout(branches);
      const focus = analyzeFocusedNeighborhood(graph, "src", policy);
      assert.equal(focus.truncated, delta > 0);
      assert.equal(focus.hiddenEndpointCount, Math.max(0, delta));
      assert.equal(focus.nodeIds.length, graph.nodes.length - Math.max(0, delta));
      assert.equal(focus.cutEdges.length, Math.max(0, delta));
      const reversed = analyzeFocusedNeighborhood({ ...graph, edges: [...graph.edges].reverse() }, "src", policy);
      assert.deepEqual(reversed.nodeIds, focus.nodeIds);
    }
  }
});

test("Fanout grouping counts branches on the same routing net and Auto sees the projected hub", () => {
  for (const n of [7, 8, 9, 998, 999]) {
    const graph = fanout(n);
    const projected = applyWorkspaceGraphTransforms(graph);
    const plain = applyWorkspaceGraphTransforms(graph, { useFanoutHubs: false });
    assert.equal(plain.nodes.length, n + 1);
    assert.deepEqual(projected.nodes.filter(node => node.kind === "hub").map(hub => hub.ref.fanout), n >= 8 ? [n] : []);
    assert.equal(resolveRenderBackend(plain), "svg");
    assert.equal(resolveRenderBackend(projected), n === 999 ? "canvas" : "svg");
  }
  const split = fanout(8);
  split.edges[0].routingNet = "other";
  assert.equal(applyWorkspaceGraphTransforms(split).nodes.length, 9);
});

function displayScene(count) {
  const symbolSpec = svgElement("g", { class: "node" });
  const nodes = Array.from({ length: count }, (_, i) => ({
    id: "node" + i, x: (i % 50) * 10, y: Math.floor(i / 50) * 10, width: 8, height: 8, symbolSpec
  }));
  return createDisplayScene({ bounds: { width: 640, height: 420 }, nodes, wireItems: [] });
}

test("SVG default progress begins at 400 items with a first batch of 120 and finishes all items", async () => {
  for (const count of [399, 400, 401]) {
    const progress = [], markup = [];
    const mount = { innerHTML: "", querySelector: () => ({ insertAdjacentHTML: (_, html) => markup.push(html) }) };
    const scene = {
      kind: SVG_SCENE_CONTRACT, bounds: { width: 640, height: 420 }, edgeCount: 1, nodeCount: count - 1,
      readEdges: () => [svgElement("g", { class: "edge" })],
      readNodes: (start, end) => Array(end - start).fill(svgElement("g", { class: "node" }))
    };
    const result = await renderSvgSceneIntoMount(mount, scene, {
      onProgress: event => progress.push(event.rendered)
    });
    assert.equal(result.progressive, count >= 400);
    if (count >= 400) assert.deepEqual(progress.slice(0, 2), [0, 120]);
    assert.equal(progress.at(-1), count);
    const html = mount.innerHTML + markup.join("");
    assert.equal(html.match(/class="edge"/g)?.length, 1);
    assert.equal(html.match(/class="node"/g)?.length, count - 1);
  }
});

test("Canvas yields at the 8 ms target on first paint or above 6000 visible items on repaint", () => {
  for (const [count, initial, elapsed, sliced] of [
    [2, true, 7.99, false], [2, true, 8, true], [5999, false, 9, false],
    [6000, false, 9, false], [6001, false, 7.99, false], [6001, false, 8, true]
  ]) {
    const frames = [];
    let time = 0, painted = 0, complete = 0;
    const renderer = createCanvasRenderer({
      scene: { bounds: { x: 0, y: 0, width: 64, height: 64 }, nodes: Array(count - 1).fill({}), wireItems: [{}] },
      context: { canvas: { width: 64, height: 64 }, setTransform() {}, clearRect() {} },
      painter: { drawWire() { painted++; time = elapsed; }, drawNode() { painted++; } },
      requestFrame: fn => frames.push(fn), cancelFrame: () => frames.splice(0),
      now: () => time, onPaint: () => complete++, onError: assert.fail
    });
    renderer.paint({ width: 64, height: 64, projection: { scale: 1, x: 0, y: 0 }, dpr: 1, initial, isCurrent: () => true });
    frames.shift()();
    assert.equal(painted, sliced ? 1 : count);
    assert.equal(complete, sliced ? 0 : 1);
    if (sliced) frames.shift()();
    assert.deepEqual([painted, complete, frames.length], [count, 1, 0]);
  }
});

function canvasMount(frames) {
  const view = {
    performance: { now: () => 0 }, Path2D: class {},
    requestAnimationFrame: fn => frames.push(fn), cancelAnimationFrame() {},
    getComputedStyle: () => ({ getPropertyValue: () => "" })
  };
  const doc = { defaultView: view, createElement: element, createElementNS: element };
  function element() {
    return Object.assign(new EventTarget(), {
      ownerDocument: doc, style: { setProperty() {}, removeProperty() {} }, classList: { add() {} }, dataset: {},
      getBoundingClientRect: () => ({ width: 640, height: 420, left: 0, top: 0 }),
      append() {}, replaceChildren() {}, remove() {}, setAttribute() {}, removeAttribute() {},
      getContext() { return { canvas: this, setTransform() {}, clearRect() {}, drawImage() {} }; }
    });
  }
  return element();
}

test("Canvas retains the previous bitmap during a gesture starting at 1500 visible items", () => {
  for (const count of [1499, 1500, 1501]) {
    const frames = [];
    const host = createCanvasViewportHost({ mountElement: canvasMount(frames), displayScene: displayScene(count),
      onWarning: assert.fail, onError: assert.fail });
    frames.shift()();
    assert.equal(host.inspect().visibleCount, count);
    host.setGesturePreview("pan", true);
    host.setTransform({ x: 1, y: 0, scale: 1 });
    assert.equal(frames.length, count < 1500 ? 1 : 0);
    host.setGesturePreview("pan", false);
    assert.equal(frames.length, 1);
    frames.shift()();
    assert.equal(host.inspect().painting, false);
    host.dispose();
  }
});

test("Workspace streams replies at one Mi UTF-16 ID units before deduplicating repeated branch IDs", async () => {
  const wire = { id: "w", routeId: "route", logicalEdgeIds: Array(1024).fill("🔌") };
  const wireUnits = wire.id.length + wire.routeId.length + wire.logicalEdgeIds.join("").length;
  for (const delta of [-1, 0, 1]) {
    const result = {
      graph: { label: "ignored".repeat(10) }, fullGraph: { edges: [{ id: "e".repeat(2 ** 20 - wireUnits + delta) }] },
      scene: { spatialGeometry: { base: {} }, wireItems: [wire] }
    };
    const messages = [];
    const port = { postMessage(data) { if (!data.progress) messages.push(data); } };
    installWorkspaceComputeWorker(port, { build: () => result, createCache: () => ({}) });
    const request = { scope: "doc", sources: { moduleLibrary: [{ name: "m" }] },
      moduleName: "m", provider: DEFAULT_LAYOUT_PROVIDER_ID, options: {} };
    await port.onmessage({ data: { id: 1, request } });
    if (delta < 0) {
      assert.equal(messages.shift().result, result);
      continue;
    }
    const read = createWorkerMessageReader();
    let received;
    for (let index = 0; index < 8; index++) {
      const { chunk } = messages.shift();
      assert.equal(chunk.index, index);
      received = read(chunk);
      if (chunk.done) break;
      await port.onmessage({ data: { id: 1, nextChunk: index + 1 } });
    }
    assert.deepEqual(received, result);
    assert.equal(messages.length, 0);
  }
});

test("Provider request deadline, cancellation grace and proxy ceilings are independent", async () => {
  for (const timeoutMs of [undefined, 1, 300000]) {
    const timers = new Map(), calls = [], logs = [];
    const client = createProviderClient({
      setTimeout(fn, ms) { timers.set(ms, fn); return ms; }, clearTimeout: id => timers.delete(id),
      fetch(url, init) { calls.push({ signal: init.signal, ...JSON.parse(init.body) }); return new Promise(() => {}); },
      logProcess: (level, phase, message, details) => logs.push(details)
    });
    const pending = client.request("design.getInfo", {}, { timeoutMs });
    const wait = timeoutMs ?? 15000;
    timers.get(wait)();
    await assert.rejects(pending, error => error.code === "provider.timeout" && error.cause.name === "TimeoutError");
    assert.equal(calls[0].signal.aborted, true);
    assert.equal(calls[1].method, "design.cancelRequest");
    assert.equal(calls[1].params.requestId, calls[0].id);
    assert.equal(calls[1].signal.aborted, false);
    timers.get(1000)();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls[1].signal.aborted, true);
    assert.equal(timers.size, 0);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].error.code, "provider.timeout");
  }
  for (const timeoutMs of [0, 300001]) assert.throws(() => createProviderClient({ timeoutMs }), TypeError);
  for (const timeoutMs of [1, 15000]) assert.doesNotThrow(() => createProviderProxy({ timeoutMs }));
  for (const timeoutMs of [0, 15001]) assert.throws(() => createProviderProxy({ timeoutMs }), { code: "provider.invalid-policy" });
});
