import assert from "node:assert/strict";
import test from "node:test";
import { createProcessLog } from "../../src/app/processLog.js";
import { createWorkspacePresentation } from "../../src/app/workspace_presentation.js";
import { createWorkspaceRenderController } from "../../src/app/workspace_render_controller.js";
import { createRenderGeneration } from "../../src/render/renderGeneration.js";
import { createWorkspaceSvgDom } from "../helpers/workspace_svg_dom.js";

const camera = { transform: { x: 8, y: 10, scale: 1.5 }, viewportFrame: null };
const workspace = { graph: { moduleName: "root", nodes: [], edges: [], layoutProvider: "native-layered" },
  scene: { kind: "svg-scene.v1", edgeCount: 0, nodeCount: 0, bounds: { x: 0, y: 0, width: 640, height: 420 },
    readNodes: () => [], readEdges: () => [], readDisplayScene: () => ({ kind: "display-scene.v1" }) } };

for (const navigation of [false, true]) {
  test(`Single ${navigation ? "pin navigation" : "import"} uses the destination session, not the original camera or path root`, async () => {
    const target = createWorkspaceSvgDom().createMount(), logs = [];
    const previous = { documentId: "old", documentRevision: 1, unitId: "oldModule", sessionId: "single:primary" };
    const destination = { ...previous, unitId: "child", ...(navigation ? {} : { documentId: "imported", documentRevision: 9 }) };
    const context = { sourceRevision: destination.documentRevision, documentId: destination.documentId,
      sessionId: destination.sessionId, jobId: "job:21", signal: new AbortController().signal };
    let active = previous, callbacks, disposed = 0, replaced = 0;
    const presentation = createWorkspacePresentation({
      readPreference: () => "canvas", readViewportData: () => ({ ...camera, isDisplayed: true, context: active }),
      createCanvasHost(options) {
        callbacks = options;
        options.onPaintComplete();
        return { backend: "canvas", dispose() { disposed++; } };
      },
      logProcess(level, phase, message, details) {
        logs.push({ level, phase, details });
        throw new Error("log sink unavailable");
      },
      onBackendReplacement() { replaced++; }
    });
    const state = { currentModule: { name: previous.unitId }, compare: { active: false },
      document: { documentId: previous.documentId, sourceRevision: previous.documentRevision } };
    const controller = createWorkspaceRenderController({ state, elements: { mount: target }, presentation,
      compute: { supports: () => true, build(input) { assert.equal(input.module.name, destination.unitId); return workspace; } },
      services: { bindViewHistoryCallbacks: options => options, renderGeneration: createRenderGeneration(),
        getCurrentLayoutProvider: () => ({ id: "native-layered" }), logProcess() {},
        singleViewSession: { readQuery: () => ({}), readState: () => camera },
        workspaceExecution: { async execute(request) {
          const value = await request.tasks[0].run(context);
          const candidate = await request.preparePresentation([{ context, artifact: { value } }]);
          assert.equal(candidate.install(), true);
          active = destination;
        } }
      } });
    const module = { name: destination.unitId };
    await controller.renderCurrentModuleGraph(navigation
      ? { navigationCandidate: { prepareInput: previous => ({ ...previous, module }), isCurrent: () => true } }
      : { viewCandidate: { single: { module }, viewportData: camera } });
    assert.equal(presentation.backend(target), "canvas");
    const error = new Error("paint failed", { cause: new Error("failed buffer") });
    callbacks.onError(error);
    callbacks.onContextLost(new Error("duplicate"));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(replaced, 1);
    assert.equal(disposed, 1);
    assert.equal(target.dataset.renderBackend, "svg");
    assert.equal(logs.length, 1);
    const [{ level, phase, details }] = logs;
    assert.equal(level, "warning");
    assert.equal(phase, "render");
    assert.equal(details.error, error);
    assert.equal(details.code, "render.canvas-paint-failed");
    assert.equal(details.jobId, context.jobId);
    for (const [key, value] of Object.entries(destination)) assert.equal(details[key], value, key);
  });
}

function compareSides() {
  const dom = createWorkspaceSvgDom();
  return ["left", "right"].map(side => {
    const target = dom.createMount();
    target.innerHTML = "<svg></svg>";
    return { side, target, workspace, viewportData: camera, context: { unitId: "top", sessionId: "compare:" + side } };
  });
}

for (const outcome of ["failed", "cancelled", "replaced", "new revision"]) {
  test(`SVG fallback refresh after Compare context loss scopes its diagnostic when ${outcome}`, async () => {
    const side = compareSides()[1], { target } = side;
    const context = { ...side.context, documentId: "doc:right", documentRevision: 7, jobId: "job:2" };
    side.context = context;
    const current = { ...context }, log = createProcessLog(), originals = [];
    const failure = new Error("Cannot refresh highlights", { cause: new Error("Cannot read selection") });
    let callbacks, installed, refreshes = 0;
    const presentation = createWorkspacePresentation({ readPreference: () => "canvas",
      readViewportData: () => ({ ...camera, isDisplayed: true, context: current }),
      createCanvasHost(options) {
        callbacks = options;
        options.onPaintComplete();
        return { backend: "canvas", dispose() {} };
      },
      logProcess(level, phase, message, details) {
        originals.push(details.error);
        log.append({ level, phase, message, details });
        throw new Error("Log sink unavailable");
      },
      onBackendReplacement(mount) {
        refreshes++;
        installed = mount.firstElementChild;
        if (outcome === "failed") throw failure;
        if (outcome === "cancelled") throw new DOMException("Refresh cancelled", "AbortError");
        if (outcome === "replaced") target.innerHTML = "<svg></svg>";
        if (outcome === "new revision") current.documentRevision++;
        return Promise.reject(failure);
      }
    });
    const candidate = await presentation.stage([side], () => true, undefined, { context: { requestId: "render:8" } });
    assert.equal(candidate.install(), true);
    const loss = new Error("Graphics context lost");
    callbacks.onContextLost(loss);
    callbacks.onError(new Error("Duplicate failure"));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(refreshes, 1);
    assert.equal(installed.localName, "svg");
    assert.equal(presentation.backend(target), "svg");
    assert.equal(log.size, outcome === "failed" ? 2 : 1);
    const entries = log.entries();
    assert.deepEqual(log.toJsonLines().split("\n").map(JSON.parse), entries);
    assert.equal(entries[0].details.code, "render.canvas-context-lost");
    assert.equal(originals[0], loss);
    if (outcome !== "failed") return;
    assert.equal(target.firstElementChild, installed);
    assert.ok(presentation.isMounted(target, workspace.graph));
    assert.equal(originals[1], failure);
    const { level, phase, details } = entries[1];
    assert.equal(level, "warning");
    assert.equal(phase, "render");
    for (const [key, value] of Object.entries({ ...context, requestId: "render:8", view: "compare", side: "right",
      operation: "render.canvas", code: "render.canvas-fallback-refresh-failed", provider: workspace.graph.layoutProvider,
      moduleName: "root", viewMode: "whole", fallbackBackend: "svg", recovery: "svg-mounted" })) assert.equal(details[key], value, key);
    assert.match(details.error.stack, /Cannot refresh highlights/);
    assert.equal(details.error.cause.message, failure.cause.message);
  });
}

test("Canvas and SVG failures preparing the right pane preserve both committed Compare drawings", async () => {
  const sides = compareSides(), failures = [], logs = [], disposed = [];
  const originals = sides.map(side => side.target.firstElementChild);
  const drawError = new Error("Cannot draw the right pane");
  const svgError = new Error("Cannot construct SVG");
  sides[1].workspace = { ...workspace, scene: { ...workspace.scene, readNodes() { throw svgError; } } };
  const presentation = createWorkspacePresentation({ readPreference: () => "canvas",
    createCanvasHost({ viewportElement, onPaintComplete, onError }) {
      if (viewportElement === sides[1].target) onError(drawError);
      else onPaintComplete();
      return { dispose() { disposed.push(viewportElement); } };
    }, logProcess: (...args) => logs.push(args) });
  await assert.rejects(presentation.stage(sides, () => true, (error, index) => failures.push({ error, index })),
    actual => actual === svgError);
  assert.deepEqual(failures, [{ error: svgError, index: 1 }], "the caller owns the final mount error");
  assert.equal(logs.length, 1);
  const [[level, , , details]] = logs;
  assert.equal(level, "warning");
  assert.equal(details.code, "render.canvas-paint-failed");
  assert.equal(details.view, "compare");
  assert.equal(details.side, "right");
  assert.equal(details.fallbackBackend, "svg");
  assert.equal(details.error, drawError);
  for (const [index, { target }] of sides.entries()) {
    assert.equal(target.firstElementChild, originals[index]);
    assert.equal(disposed.filter(item => item === target).length, 1);
  }
});

test("a prepared Compare side that loses its context rejects both replacements before either mount changes", async () => {
  const sides = compareSides(), hosts = [], failures = [], logs = [];
  const originals = sides.map(side => side.target.firstElementChild);
  const presentation = createWorkspacePresentation({ readPreference: () => "canvas",
    createCanvasHost(options) {
      const host = { callbacks: options, disposed: false, dispose() { this.disposed = true; } };
      hosts.push(host);
      options.onPaintComplete();
      return host;
    }, logProcess: (...args) => logs.push(args) });
  const candidate = await presentation.stage(sides, () => true, (error, index) => failures.push({ error, index }));
  const error = new Error("ready Canvas lost before install");
  hosts[0].callbacks.onContextLost(error);
  assert.throws(() => candidate.install(), actual => actual === error);
  assert.deepEqual(failures, [{ error, index: 0 }]);
  assert.deepEqual(logs, [], "the install error belongs to the calling workspace, no SVG fallback was attempted");
  for (const [index, { target }] of sides.entries()) {
    assert.equal(target.firstElementChild, originals[index]);
    assert.equal(hosts[index].disposed, true);
  }
});

for (const changed of ["documentRevision", "unitId", "sessionId"]) {
  test(`a late Canvas failure cannot leak into a new ${changed} with the same document id`, async () => {
    let callbacks, disposed = 0;
    const logs = [];
    const context = { documentId: "document:primary", documentRevision: 1, unitId: "top", sessionId: "single:primary" };
    const target = { childNodes: [], dataset: {}, isConnected: true,
      ownerDocument: { createElement: () => ({}) },
      replaceChildren(...children) { this.childNodes = children; },
      contains(node) { return this.childNodes.includes(node); },
      get firstElementChild() { return this.childNodes[0]; } };
    const presentation = createWorkspacePresentation({ readPreference: () => "canvas",
      readViewportData: () => ({ transform: { x: 0, y: 0, scale: 1 }, isDisplayed: true, context: { ...context } }),
      createCanvasHost(options) {
        callbacks = options;
        options.onPaintComplete();
        return { backend: "canvas", inspect: () => ({}), hitTest: () => null, dispose() { disposed++; } };
      },
      logProcess: (...args) => logs.push(args), onBackendReplacement() { throw new Error("Stale fallback must not install"); } });
    const candidate = await presentation.stage([{ target, workspace }], () => true);
    assert.equal(candidate.install(), true);
    context[changed] = changed === "documentRevision" ? 2 : "replacement";
    callbacks.onContextLost(new Error("Old graphics context failed", { cause: new Error("Original cause") }));
    await Promise.resolve(); await Promise.resolve();
    assert.deepEqual(logs, []);
    assert.equal(presentation.backend(target), "canvas");
    presentation.release(target);
    assert.equal(disposed, 1);
  });
}
