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

function transactionBackend(target, { failObserver = () => false } = {}) {
  const hosts = [], observers = [], diagnostics = [];
  target.ownerDocument.defaultView = { MutationObserver: class {
    constructor(callback) { this.callback = callback; this.connected = false; observers.push(this); }
    observe() {
      if (failObserver(observers.indexOf(this))) throw Object.assign(new Error("Observer activation failed"), { code: "test.observer-failed" });
      this.connected = true;
    }
    disconnect() { this.connected = false; }
  } };
  const backend = createWorkspaceCanvasBackend({
    createHost(options) {
      const host = { backend: "canvas", disposeCount: 0, dispose() { this.disposeCount++; },
        inspect: () => ({ hostId: hosts.length }), hitTest: () => ({ kind: "node", nodeId: "retained" }) };
      hosts.push(host);
      options.onPaintComplete();
      return host;
    },
    readPreference: () => "canvas", logProcess: (...args) => diagnostics.push(args)
  });
  const options = { isCurrent: () => true, fallback() { throw new Error("Unexpected fallback"); } };
  return { backend, hosts, observers, diagnostics, async prepare() { return backend.prepare(target, workspace, options); },
    async install() {
      const presentation = await backend.prepare(target, workspace, options);
      target.children = presentation.nodes;
      presentation.activate(); presentation.finalize();
      return presentation;
    } };
}

test("failed camera commit can restore the retained Canvas host, observer and inspection proxy", async () => {
  const target = viewport(), f = transactionBackend(target);
  const initial = await f.install(), originalInspect = target.__ngbViewportInspect;
  const replacement = await f.prepare();
  target.children = replacement.nodes;
  replacement.activate();
  assert.equal(getViewportHost(target), f.hosts[1]);
  assert.equal(f.hosts[0].disposeCount, 0, "activation must retain the old backing buffers");
  assert.equal(f.observers[0].connected, false);
  replacement.rollback();
  target.children = initial.nodes;
  assert.equal(getViewportHost(target), f.hosts[0]);
  assert.equal(f.hosts[0].disposeCount, 0);
  assert.equal(f.hosts[1].disposeCount, 1);
  assert.equal(f.observers[0].connected, true);
  assert.equal(f.observers[1].connected, false);
  assert.equal(target.__ngbViewportInspect, originalInspect);
  assert.equal(target.__ngbViewportInspect().hitTest().nodeId, "retained");
  replacement.discard(); replacement.rollback(); replacement.finalize();
  assert.equal(f.hosts[1].disposeCount, 1, "rollback/discard/finalize are idempotent");
  assert.deepEqual(f.diagnostics, []);
  f.backend.release(target);
  assert.equal(f.hosts[0].disposeCount, 1);
});

test("successful replacement disposes the old Canvas only when the transaction finalizes", async () => {
  const target = viewport(), f = transactionBackend(target);
  await f.install();
  const next = await f.prepare();
  target.children = next.nodes;
  next.activate();
  assert.deepEqual(f.hosts.map(host => host.disposeCount), [0, 0]);
  next.finalize(); next.finalize(); next.discard(); next.rollback();
  assert.deepEqual(f.hosts.map(host => host.disposeCount), [1, 0]);
  assert.equal(getViewportHost(target), f.hosts[1]);
  assert.equal(f.observers[0].connected, false);
  f.backend.release(target);
  assert.deepEqual(f.hosts.map(host => host.disposeCount), [1, 1]);
});

test("Canvas-to-SVG suspension can roll back without disposing or losing its observer", async () => {
  const target = viewport(), f = transactionBackend(target);
  const initial = await f.install();
  const suspended = f.backend.suspend(target);
  target.children = [{ svg: true }];
  assert.equal(f.backend.hasCanvas(target), false);
  assert.equal(f.hosts[0].disposeCount, 0);
  suspended.rollback();
  target.children = initial.nodes;
  assert.equal(f.backend.hasCanvas(target), true);
  assert.equal(getViewportHost(target), f.hosts[0]);
  assert.equal(f.observers[0].connected, true);
  suspended.finalize(); suspended.rollback();
  assert.equal(f.hosts[0].disposeCount, 0);
  f.backend.release(target);
});

test("Canvas-to-SVG finalization disposes the suspended host exactly once", async () => {
  const target = viewport(), f = transactionBackend(target);
  await f.install();
  const suspended = f.backend.suspend(target);
  suspended.finalize(); suspended.finalize(); suspended.rollback();
  assert.equal(f.backend.hasCanvas(target), false);
  assert.equal(f.hosts[0].disposeCount, 1);
  assert.equal(f.observers[0].connected, false);
  assert.equal(target.dataset.renderBackend, undefined);
  assert.equal(target.__ngbViewportInspect, undefined);
  f.backend.release(target);
  assert.equal(f.hosts[0].disposeCount, 1);
});

test("observer activation failure retains the original exception and permits Canvas rollback", async () => {
  const target = viewport(), f = transactionBackend(target, { failObserver: index => index === 1 });
  const initial = await f.install();
  const next = await f.prepare();
  target.children = next.nodes;
  assert.throws(() => next.activate(), { code: "test.observer-failed" });
  next.rollback();
  target.children = initial.nodes;
  assert.equal(getViewportHost(target), f.hosts[0]);
  assert.equal(f.observers[0].connected, true);
  assert.deepEqual(f.hosts.map(host => host.disposeCount), [0, 1]);
  assert.deepEqual(f.diagnostics, [], "the owning candidate boundary logs the original activation error");
  f.backend.release(target);
});

test("discarding an uninstalled candidate and releasing an unfinalized replacement do not leak hosts", async () => {
  const target = viewport(), f = transactionBackend(target);
  await f.install();
  const abandoned = await f.prepare();
  const discard = abandoned.discard;
  discard(); discard();
  assert.deepEqual(f.hosts.map(host => host.disposeCount), [0, 1]);
  assert.equal(getViewportHost(target), f.hosts[0]);
  const next = await f.prepare();
  target.children = next.nodes;
  next.activate();
  f.backend.release(target);
  next.discard(); next.rollback(); next.finalize();
  assert.deepEqual(f.hosts.map(host => host.disposeCount), [1, 1, 1]);
  assert.equal(f.backend.hasCanvas(target), false);
});

test("a stale suspension rollback cannot unregister a newer committed Canvas", async () => {
  const target = viewport(), f = transactionBackend(target);
  await f.install();
  const suspended = f.backend.suspend(target);
  await f.install();
  suspended.rollback();
  assert.equal(getViewportHost(target), f.hosts[1]);
  assert.deepEqual(f.hosts.map(host => host.disposeCount), [1, 0]);
  f.backend.release(target);
});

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

test("a replacement on the same document rejects late warnings and a queued fallback from the old host", async () => {
  const target = viewport(), diagnostics = [];
  let callbacks, fallbacks = 0;
  const backend = createWorkspaceCanvasBackend({ readPreference: () => "canvas",
    createHost(options) {
      callbacks = options;
      options.onPaintComplete();
      return { backend: "canvas", dispose() {} };
    }, logProcess: (...args) => diagnostics.push(args) });
  const options = { isCurrent: () => true, fallback() { fallbacks++; } };
  const first = await backend.prepare(target, workspace, options);
  target.children = first.nodes;
  first.activate();
  const old = callbacks;
  const next = await backend.prepare(target, workspace, options);
  old.onContextLost(new Error("Was current when the event arrived"));
  target.children = next.nodes;
  next.activate();
  next.finalize();
  old.onError(new Error("Late error"));
  old.onWarning(new Error("Late warning"), { primitiveType: "wire-label" });
  await Promise.resolve();
  assert.equal(fallbacks, 0);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0][3].code, "render.canvas-context-lost");
  assert.equal(backend.hasFailed(target), false);
  backend.release(target);
});

test("Canvas measurement warnings keep the wire interactive and do not trigger renderer fallback", async () => {
  const target = viewport(), diagnostics = [];
  let warn;
  const backend = createWorkspaceCanvasBackend({
    createHost(options) {
      warn = options.onWarning;
      options.onPaintComplete();
      return { backend: "canvas", dispose() {} };
    },
    readPreference: () => "canvas", logProcess: (...args) => diagnostics.push(args)
  });
  const presentation = await backend.prepare(target, workspace, { isCurrent: () => true });
  target.children = presentation.nodes;
  presentation.activate();
  const error = new Error("Cannot measure label");
  for (let i = 0; i < 2; i++) warn(error, { primitiveType: "wire-label" });
  assert.equal(diagnostics.length, 1);
  const [[level, phase, message, details]] = diagnostics;
  assert.equal(level, "warning");
  assert.equal(phase, "render");
  assert.equal(message, "Canvas could not measure a wire label");
  assert.equal(details.code, "render.canvas-primitive-degraded");
  assert.equal(details.recovery, "wire-hit-retained");
  assert.equal(details.fallbackBackend, undefined);
  assert.equal(details.error, error);
  assert.equal(backend.hasFailed(target), false);
  backend.release(target);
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

test("Canvas hydration checks cancellation between chunks and logs an active failure only once", async () => {
  const target = viewport(), diagnostics = [];
  const backend = createWorkspaceCanvasBackend({
    createHost: () => assert.fail("Cancelled hydration cannot mount"),
    readPreference: () => "canvas", logProcess: (...args) => diagnostics.push(args)
  });
  const controller = new AbortController();
  const error = new TypeError("Invalid Canvas record", { cause: new Error("Missing geometry") });
  let cancel = true, closed = 0;
  const candidate = { ...workspace, scene: {
    readDisplayScene: () => assert.fail("Use the progressive reader"),
    *prepareDisplayScene() {
      try {
        if (cancel) controller.abort();
        yield { completed: 1, total: 2 };
        throw error;
      } finally { closed++; }
    }
  } };
  const options = { isCurrent: () => true, context: { documentId: "doc1", side: "left" } };
  assert.equal(await backend.prepare(target, candidate, { ...options, renderSignal: controller.signal }), null);
  assert.equal(closed, 1);
  assert.deepEqual(diagnostics, []);
  cancel = false;
  assert.equal(await backend.prepare(target, candidate, options), null);
  assert.equal(closed, 2);
  assert.equal(diagnostics.length, 1);
  const [[level, phase, , details]] = diagnostics;
  assert.equal(level, "warning");
  assert.equal(phase, "render");
  assert.equal(details.code, "render.canvas-prepare-failed");
  assert.equal(details.documentId, "doc1");
  assert.equal(details.side, "left");
  assert.equal(details.error, error);
  assert.equal(details.fallbackBackend, "svg");
});

test("aborting Canvas hydration settles even if the first yield is suspended", async () => {
  const controller = new AbortController(), target = viewport();
  const f = transactionBackend(target);
  let started = false, resume, pending;
  const candidate = { ...workspace, scene: {
    ...workspace.scene, *prepareDisplayScene() { started = true; }
  } };
  const schedule = globalThis.setTimeout;
  try {
    globalThis.setTimeout = callback => { resume = callback; };
    pending = f.backend.prepare(target, candidate, { isCurrent: () => true, signal: controller.signal });
  } finally { globalThis.setTimeout = schedule; }
  controller.abort();
  try {
    const result = await Promise.race([pending, new Promise(resolve => setImmediate(() => resolve("pending")))]);
    assert.equal(result, null);
  } finally { resume?.(); }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(started, false);
  assert.deepEqual(f.hosts, []);
  assert.deepEqual(f.diagnostics, []);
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
