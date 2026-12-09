import assert from "node:assert/strict";
import test from "node:test";
import { createWorkspaceCanvasBackend } from "../../src/app/workspace_canvas_backend.js";
import { createDisplayScene } from "../../src/render/display_scene.js";
import { getSceneSpatialIndex } from "../../src/render/scene_spatial_index.js";
import { getViewportHost } from "../../src/ui/viewport_host.js";

const workspace = { graph: { moduleName: "top", nodes: [], edges: [], layoutProvider: "native-layered" },
  scene: { readDisplayScene: () => ({ kind: "display-scene.v1" }) } };

function viewport() {
  return {
    dataset: {},
    children: [],
    ownerDocument: { createElement: () => ({}) },
    contains(child) { return this.children.includes(child); }
  };
}

test("Canvas registers only on installation; live context loss falls back once and releases the host", async () => {
  const target = viewport(), diagnostics = [];
  let callbacks, disposed = 0, fallbacks = 0;
  const host = { backend: "canvas", dispose() { disposed += 1; } };
  const backend = createWorkspaceCanvasBackend({
    createHost(options) {
      callbacks = options;
      options.onPaintComplete();
      return host;
    },
    readPreference: () => "canvas",
    logProcess(...args) { diagnostics.push(args); }
  });
  const presentation = await backend.prepare(target, workspace, {
    isCurrent: () => true,
    context: { documentId: "netlist:test.v", side: "right", requestId: 3 },
    async fallback(candidate, isCurrent) {
      assert.equal(candidate, workspace);
      assert.equal(isCurrent(), true);
      fallbacks += 1;
      backend.release(target);
      assert.equal(isCurrent(), false);
    }
  });
  assert.equal(backend.hasCanvas(target), false);
  target.children = presentation.nodes;
  presentation.activate();
  assert.equal(getViewportHost(target), host);
  const failure = new Error("Graphics context lost");
  callbacks.onContextLost(failure);
  callbacks.onContextLost(failure);
  await Promise.resolve();
  assert.equal(fallbacks, 1);
  assert.equal(disposed, 1);
  assert.equal(backend.hasCanvas(target), false);
  const [[level, phase, , details]] = diagnostics;
  assert.equal(level, "warning");
  assert.equal(phase, "render");
  assert.equal(details.code, "render.canvas-context-lost");
  assert.equal(details.error, failure);
  assert.equal(details.side, "right");
  assert.equal(details.requestId, 3);
  assert.equal(details.fallbackBackend, "svg");
});

test("Canvas initialization failure is recoverable, while superseded first paint is silent", async () => {
  const target = viewport(), diagnostics = [];
  const failure = Object.assign(new Error("Canvas 2D context is unavailable"), { code: "render.canvas-context-lost" });
  let disposeCount = 0, wantsFailure = true;
  const backend = createWorkspaceCanvasBackend({
    createHost() {
      if (wantsFailure) throw failure;
      return { dispose() { disposeCount += 1; } };
    },
    readPreference: () => "canvas",
    logProcess(...args) { diagnostics.push(args); }
  });
  const options = { isCurrent: () => true, fallback() { throw new Error("Uninstalled host"); } };
  assert.equal(await backend.prepare(target, workspace, options), null);
  assert.equal(diagnostics[0][3].error, failure);
  assert.equal(backend.hasCanvas(target), false);
  wantsFailure = false;
  const controller = new AbortController();
  const pending = backend.prepare(target, workspace, { ...options, renderSignal: controller.signal });
  controller.abort();
  assert.equal(await pending, null);
  assert.equal(disposeCount, 1);
  assert.equal(diagnostics.length, 1);
});

test("canceling Adjust keeps the committed Canvas and its spatial buckets usable", async () => {
  const target = viewport(), diagnostics = [], created = [];
  const backend = createWorkspaceCanvasBackend({
    createHost(options) {
      const index = getSceneSpatialIndex(options.displayScene);
      const host = { backend: "canvas", disposed: false, dispose() { this.disposed = true; } };
      created.push({ host, index });
      if (created.length === 1) options.onPaintComplete();
      return host;
    },
    readPreference: () => "canvas",
    logProcess(...args) { diagnostics.push(args); }
  });
  const withPosition = x => {
    const scene = createDisplayScene({ bounds: { width: 800, height: 420 },
      nodes: [{ id: "adjusted-node", x, y: 30, width: 30, height: 50 }], wireItems: [] });
    return { ...workspace, scene: { readDisplayScene: () => scene } };
  };
  const options = { isCurrent: () => true, fallback() { throw new Error("Canceled Canvas must not fall back"); } };
  const initial = await backend.prepare(target, withPosition(20), options);
  target.children = initial.nodes;
  initial.activate();

  const controller = new AbortController();
  const pending = backend.prepare(target, withPosition(580), { ...options, adjusted: true, renderSignal: controller.signal });
  assert.equal(created[1].index.updatedBucketCount, 2);
  assert.equal(created[1].index.hitTestPoint(590, 45).nodeId, "adjusted-node");
  controller.abort();
  assert.equal(await pending, null);
  assert.equal(created[1].host.disposed, true);
  assert.equal(created[0].host.disposed, false);
  assert.equal(getViewportHost(target), created[0].host);
  assert.deepEqual(target.children, initial.nodes);
  assert.equal(created[0].index.hitTestPoint(30, 45).nodeId, "adjusted-node");
  assert.equal(created[0].index.hitTestPoint(590, 45), null);
  assert.deepEqual(diagnostics, []);
  backend.release(target);
});
