import assert from "node:assert/strict";
import test from "node:test";
import { createAppState } from "../../src/app/appState.js";
import { createWorkspaceRenderController } from "../../src/app/workspace_render_controller.js";
import { createWorkspacePresentation } from "../../src/app/workspace_presentation.js";
import { createWorkspaceViewportCommit } from "../../src/app/workspace_viewport_commit.js";
import { createWorkspaceExecution } from "../../src/application/workspace_execution.js";
import { createRenderGeneration } from "../../src/render/renderGeneration.js";
import { createSvgScene, svgElement } from "../../src/render/svg_scene_renderer.js";
import { createViewportFrame } from "../../src/foundation/viewport_frame.js";
import { createViewportProjection } from "../../src/foundation/viewport.js";
import { createTestViewBridges } from "../helpers/view_session_bridges.js";
import { createWorkspaceSvgDom } from "../helpers/workspace_svg_dom.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { createCompareWorkspaceController } from "../../src/app/compare_workspace_controller.js";
import { prepareCompareWorkspace } from "../../src/app/compareWorkspace.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const oldBounds = { x: 0, y: 0, width: 640, height: 420 };
const nextBounds = { x: -4000, y: -3000, width: 5000, height: 3800 };
const turn = () => new Promise(resolve => setImmediate(resolve));

function harness(t, { existing = true, failureAt } = {}) {
  const previousFrame = globalThis.requestAnimationFrame, frames = [];
  globalThis.requestAnimationFrame = callback => frames.push(callback);
  t.after(() => {
    if (previousFrame === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = previousFrame;
  });
  const dom = createWorkspaceSvgDom(), mount = dom.createMount();
  const state = createAppState(), oldGraph = { moduleName: "top", nodes: [], edges: [] };
  Object.assign(state, { document: { documentId: "svg-atomicity", sourceRevision: 1 },
    currentModule: { name: "top", displayName: "Top", cells: [] }, design: { modules: [] },
    fullGraph: oldGraph, autoGraph: oldGraph, graph: oldGraph, scene: { bounds: oldBounds },
    singleWorkspaceIdentity: existing ? "old-valid-workspace" : null });
  const bridges = createTestViewBridges(state);
  const oldFrame = createViewportFrame(oldBounds, dom.rect);
  bridges.singleViewSession.dispatch({ type: "viewport.set", viewport: { x: 25, y: -30, scale: 2 }, viewportFrame: oldFrame });
  const before = bridges.singleViewSession.readState(), history = state.viewHistory, events = [], failures = [], cancellations = [];
  const failure = new Error("SVG candidate failed", { cause: new Error("original primitive failure") });
  const log = createProcessLog(), abort = new AbortController();
  const baseCommit = createWorkspaceViewportCommit({ readSingleViewSession: () => bridges.singleViewSession, sideOf: () => null });
  const readViewportData = () => { const s = bridges.singleViewSession.readState(); return {
    transform: s.viewport, viewportFrame: s.viewportFrame, context: { documentId: state.document.documentId }, isDisplayed: true
  }; };
  const presentation = createWorkspacePresentation({ readPreference: () => "svg", readViewportData,
    commitViewportData(target, viewport, frame, options) {
      events.push(options?.restore ? "rollback-camera" : "camera");
      baseCommit(target, viewport, frame, options);
      if (failureAt === "camera" && !options?.restore) throw failure;
    } });
  if (existing) {
    mount.innerHTML = '<svg viewBox="0 0 640 420"><g class="schematic-content"><g class="edges"></g><g class="nodes"></g></g></svg>';
    presentation.markSvg(mount, oldGraph);
  }
  const oldRoot = mount.firstElementChild, oldInspect = mount.__ngbViewportInspect;
  let reads = 0, published = 0, completion;
  const nextGraph = { moduleName: "top", nodes: Array.from({ length: 400 }, (_, index) => ({ id: `next:${index}` })), edges: [] };
  const scene = createSvgScene({ kind: "svg-scene.v1", bounds: nextBounds, edgeCount: 0, nodeCount: 400,
    readEdges: () => [], readNodes(start, end) {
      reads++;
      if (failureAt === "batch" && start > 0) throw failure;
      return Array.from({ length: end - start }, (_, offset) => svgElement("rect", {
        x: -100 + start + offset, y: -100, width: 20, height: 20 }));
    } });
  const workspace = { fullGraph: nextGraph, autoGraph: nextGraph, graph: nextGraph, scene };
  // Layout has already produced this candidate. All scheduling, lazy SVG
  // preparation, installation, camera commit and publication below are real.
  const execution = createWorkspaceExecution({ jobs: {
    isCurrent: () => true,
    runSync: request => ({ status: "prepared", context: { sessionId: request.sessionId }, artifact: { value: workspace },
      publish() { published++; events.push("publish"); return { status: "committed", artifact: { value: workspace } }; }, cancel() {} })
  } });
  const services = new Proxy({ ...bridges, renderGeneration: createRenderGeneration(),
    getCurrentLayoutProvider: () => ({ id: "test-provider", label: "Test provider", executionMode: "sync" }),
    workspaceExecution: { execute(request) { completion = execution.execute(request); return completion; } },
    logProcess: (level, phase, message, details) => log.append({ level, phase, message, details })
  }, { get: (target, key) => key in target ? target[key] : () => {} });
  const controller = createWorkspaceRenderController({ state, elements: { mount }, presentation, services });
  controller.renderCurrentModuleGraph({ signal: abort.signal, onFailed: error => failures.push(error), onCancelled: () => cancellations.push(true) });
  return { dom, state, history, oldGraph, oldRoot, oldInspect, before, mount, bridges, presentation, nextGraph, scene, frames,
    abort, failure, failures, cancellations, log, events, reads: () => reads, published: () => published,
    async settle() {
      for (let round = 0; round < 20; round++) { for (const frame of frames.splice(0)) frame(); await turn(); }
      await completion;
    } };
}

function retained(h) {
  const after = h.bridges.singleViewSession.readState();
  assert.equal(h.state.graph, h.oldGraph);
  assert.equal(h.state.autoGraph, h.oldGraph);
  assert.equal(h.state.fullGraph, h.oldGraph);
  assert.equal(h.mount.firstElementChild, h.oldRoot);
  assert.equal(h.state.singleWorkspaceIdentity, "old-valid-workspace");
  assert.deepEqual(after.viewport, h.before.viewport);
  assert.deepEqual(after.viewportFrame, h.before.viewportFrame);
  assert.equal(after.computationRevision, h.before.computationRevision + 1, "only the requested computation invalidates the workspace");
  assert.equal(h.state.viewHistory, h.history, "camera preparation/rollback adds no history entry");
  assert.equal(h.mount.dataset.renderBackend, "svg");
  assert.equal(h.mount.__ngbViewportInspect, h.oldInspect);
  assert.equal(h.published(), 0);
}

for (const failureAt of ["batch", "camera"]) test(`ordinary SVG ${failureAt} failure retains the completed workspace and original diagnostics`, async t => {
  const h = harness(t, { failureAt });
  assert.equal(h.state.graph, h.oldGraph);
  assert.equal(h.mount.firstElementChild, h.oldRoot);
  await h.settle();
  retained(h);
  assert.deepEqual(h.failures, [h.failure]);
  assert.deepEqual(h.cancellations, []);
  const errors = h.log.entries({ phase: "render", level: "error" });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].details.operation, "render.mount");
  assert.equal(errors[0].details.code, "render.mount-failed");
  assert.equal(errors[0].details.outcome, "retained-workspace");
  assert.equal(errors[0].details.error.stack, h.failure.stack);
  assert.equal(errors[0].details.error.cause.message, h.failure.cause.message);
  const exported = h.log.toJsonLines().split("\n").filter(Boolean).map(line => JSON.parse(line));
  assert.deepEqual(exported.find(entry => entry.level === "error").details, errors[0].details);
});

test("ordinary SVG cancellation before the next animation frame retains the completed workspace", async t => {
  const h = harness(t);
  assert.equal(h.reads(), 0);
  h.abort.abort();
  assert.equal(h.cancellations.length, 1, "cancellation settles without waiting for a background tab's next frame");
  retained(h);
  await h.settle();
  retained(h);
  assert.equal(h.reads(), 0);
  assert.deepEqual(h.failures, []);
  assert.equal(h.log.entries({ level: "error" }).length, 0);
});

test("ordinary SVG replacement remains lazy and progressive before publishing geometry/frame/camera together", async t => {
  const h = harness(t);
  await turn();
  assert.equal(h.reads(), 0);
  assert.equal(h.frames.length, 1);
  h.frames.shift()();
  assert.equal(h.reads(), 1);
  assert.equal(h.state.graph, h.oldGraph);
  assert.equal(h.mount.firstElementChild, h.oldRoot, "first candidate batch remains detached");
  await h.settle();
  assert.equal(h.state.graph, h.nextGraph);
  assert.equal(h.state.scene, h.scene);
  assert.notEqual(h.mount.firstElementChild, h.oldRoot);
  assert.equal(h.published(), 1);
  assert.deepEqual(h.events, ["camera", "publish"]);
  const after = h.bridges.singleViewSession.readState();
  assert.deepEqual(after.viewportFrame.viewBox, nextBounds);
  assert.equal(after.computationRevision, h.before.computationRevision + 1);
  assert.equal(h.state.viewHistory, h.history);
  const old = createViewportProjection(h.dom.rect, oldBounds, h.before.viewport);
  const next = createViewportProjection(h.dom.rect, nextBounds, after.viewport);
  const a = old.sceneToScreen(20, 30), b = next.sceneToScreen(20, 30);
  assert.ok(Math.hypot(a.x - b.x, a.y - b.y) <= 1e-8);
  assert.ok(Math.abs(next.scale / old.scale - 1) <= 1e-8);
  assert.ok(h.reads() > 1, "candidate construction still uses bounded batches");
});

test("the first SVG still paints visible batches and explicit cancellation clears its partial workspace", async t => {
  const h = harness(t, { existing: false });
  await turn();
  assert.equal(h.state.graph, h.nextGraph, "a first render has no valid old workspace to retain");
  assert.ok(h.mount.firstElementChild);
  assert.equal(h.reads(), 0);
  h.frames.shift()();
  assert.equal(h.reads(), 1);
  assert.ok(h.mount.querySelector(".nodes").writes.length > 0, "first batch is visible in the real mount");
  h.abort.abort();
  await h.settle();
  assert.equal(h.state.graph, null);
  assert.equal(h.state.scene, null);
  assert.equal(h.mount.firstElementChild, null);
  assert.equal(h.cancellations.length, 1);
  assert.equal(h.log.entries({ level: "error" }).length, 0);
});

for (const mode of ["failure", "cancel"]) test(`ordinary Compare SVG ${mode} retains both committed panes and their cameras`, async t => {
  const previousFrame = globalThis.requestAnimationFrame, frames = [];
  globalThis.requestAnimationFrame = callback => frames.push(callback);
  t.after(() => { if (previousFrame === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = previousFrame; });
  const state = createAppState(), dom = createWorkspaceSvgDom();
  const source = name => `module ${name}(input a, output y); BUF u(.A(a),.Y(y)); endmodule`;
  state.design = parseVerilog(source("left") + "\n" + source("right"));
  state.document = { documentId: "compare-svg-atomicity", sourceRevision: 1, model: state.design };
  state.currentModule = state.design.modules[0];
  Object.assign(state.compare, { active: true, leftModuleName: "left", rightModuleName: "right", workspaceIdentity: "old-pair" });
  const prepared = prepareCompareWorkspace({ leftModule: state.design.modules[0], rightModule: state.design.modules[1] });
  state.compare.fullGraphs = state.compare.autoGraphs = state.compare.graphs = prepared.fullGraphs;
  state.compare.scenes = { left: { bounds: oldBounds }, right: { bounds: oldBounds } };
  const oldGraphs = state.compare.graphs, oldScenes = state.compare.scenes;
  const bridges = createTestViewBridges(state), before = {}, roots = {}, inspections = {};
  const elements = { mount: dom.createMount(), leftMount: dom.createMount(), rightMount: dom.createMount(),
    compareMount: { querySelector: () => ({}) } };
  const sideOf = target => target === elements.leftMount ? "left" : "right";
  const readViewportData = target => { const side = sideOf(target), s = bridges.compareViewSessions.readState(side); return {
    transform: s.viewport, viewportFrame: s.viewportFrame, context: { side, documentId: state.document.documentId }, isDisplayed: true
  }; };
  const presentation = createWorkspacePresentation({ readPreference: () => "svg", readViewportData,
    commitViewportData() { assert.fail("Unpublished Compare candidate cannot commit a camera"); } });
  for (const [index, side] of ["left", "right"].entries()) {
    bridges.compareViewSessions.dispatch(side, { type: "viewport.set", viewport: { x: 25 + index, y: -30, scale: 2 }, viewportFrame: createViewportFrame(oldBounds, dom.rect) });
    before[side] = bridges.compareViewSessions.readState(side);
    const mount = side === "left" ? elements.leftMount : elements.rightMount;
    mount.innerHTML = '<svg viewBox="0 0 640 420"><g class="schematic-content"><g class="edges"></g><g class="nodes"></g></g></svg>';
    presentation.markSvg(mount, oldGraphs[side]);
    roots[side] = mount.firstElementChild; inspections[side] = mount.__ngbViewportInspect;
  }
  const singleBefore = bridges.singleViewSession.readState(), failure = new Error("right lazy symbol failed", { cause: new Error("original cause") });
  const log = createProcessLog(), failures = [], cancellations = [], abort = new AbortController();
  let published = 0, completion;
  const workspaces = Object.fromEntries(["left", "right"].map(side => [side, {
    fullGraph: oldGraphs[side], autoGraph: oldGraphs[side], graph: { ...oldGraphs[side] },
    scene: createSvgScene({ kind: "svg-scene.v1", bounds: nextBounds, edgeCount: 0, nodeCount: 400,
      readEdges: () => [], readNodes(start) {
        if (mode === "failure" && side === "right" && start > 0) throw failure;
        return [svgElement("rect", { x: -100, y: -100, width: 20, height: 20 })];
      } })
  }]));
  const execution = createWorkspaceExecution({ jobs: { isCurrent: () => true,
    start(request) { const side = request.sessionId.endsWith("left") ? "left" : "right"; return {
      context: { sessionId: request.sessionId }, cancel() {}, promise: Promise.resolve({ status: "prepared",
        context: { sessionId: request.sessionId }, artifact: { value: workspaces[side] },
        publish() { published++; return { status: "committed", artifact: { value: workspaces[side] } }; } })
    }; } } });
  const services = new Proxy({ ...bridges, renderGeneration: createRenderGeneration(),
    getCurrentLayoutProvider: () => ({ id: "test-provider", label: "Test provider", executionMode: "async" }),
    workspaceExecution: { execute(request) { completion = execution.execute(request); return completion; } },
    logProcess: (level, phase, message, details) => log.append({ level, phase, message, details })
  }, { get: (target, key) => key in target ? target[key] : () => {} });
  createCompareWorkspaceController({ state, elements, services, presentation }).renderCompareGraphs({ signal: abort.signal,
    onFailed: error => failures.push(error), onCancelled: () => cancellations.push(true) });
  assert.ok(completion, "real Compare controller must reach shared workspace scheduling");
  if (mode === "cancel") abort.abort();
  for (let round = 0; round < 20; round++) { for (const frame of frames.splice(0)) frame(); await turn(); }
  await completion;
  assert.equal(state.compare.graphs, oldGraphs);
  assert.equal(state.compare.scenes, oldScenes);
  assert.equal(state.compare.workspaceIdentity, "old-pair");
  assert.equal(state.compare.layoutAbortController, null);
  assert.equal(published, 0);
  assert.equal(bridges.singleViewSession.readState(), singleBefore, "Compare failure cannot alter hidden Single");
  for (const side of ["left", "right"]) {
    const mount = side === "left" ? elements.leftMount : elements.rightMount;
    assert.equal(mount.firstElementChild, roots[side]);
    assert.equal(mount.__ngbViewportInspect, inspections[side]);
    assert.equal(mount.dataset.renderBackend, "svg");
    assert.deepEqual(bridges.compareViewSessions.readState(side).viewport, before[side].viewport);
    assert.deepEqual(bridges.compareViewSessions.readState(side).viewportFrame, before[side].viewportFrame);
    assert.equal(bridges.compareViewSessions.readState(side).computationRevision, before[side].computationRevision + 1);
  }
  assert.deepEqual(failures, mode === "failure" ? [failure] : []);
  assert.equal(cancellations.length, mode === "cancel" ? 1 : 0);
  const errors = log.entries({ level: "error" });
  assert.equal(errors.length, mode === "failure" ? 1 : 0);
  if (mode === "failure") {
    assert.equal(errors[0].details.side, "right");
    assert.equal(errors[0].details.outcome, "retained-workspace");
    assert.equal(errors[0].details.error.stack, failure.stack);
    assert.equal(errors[0].details.error.cause.message, failure.cause.message);
  }
});

test("failed SVG to Canvas cutover restores the old SVG inspection metadata and camera", async () => {
  const dom = createWorkspaceSvgDom(), mount = dom.createMount(), state = createAppState();
  state.document = { documentId: "svg-canvas-rollback" }; state.currentModule = { name: "top" };
  const bridges = createTestViewBridges(state), oldGraph = { nodes: [], edges: [] };
  bridges.singleViewSession.dispatch({ type: "viewport.set", viewport: { x: 25, y: -30, scale: 2 }, viewportFrame: createViewportFrame(oldBounds, dom.rect) });
  const before = bridges.singleViewSession.readState(), failures = [], error = new Error("camera install failed");
  const baseCommit = createWorkspaceViewportCommit({ readSingleViewSession: () => bridges.singleViewSession, sideOf: () => null });
  let disposed = 0;
  const presentation = createWorkspacePresentation({ readPreference: () => "canvas",
    readViewportData: () => ({ transform: before.viewport, viewportFrame: before.viewportFrame, context: {}, isDisplayed: true }),
    createCanvasHost(options) { options.onPaintComplete(); return { backend: "canvas", inspect: () => ({}),
      setTransform() {}, hitTest: () => null, dispose() { disposed++; } }; },
    commitViewportData(target, viewport, frame, options) { baseCommit(target, viewport, frame, options); if (!options?.restore) throw error; } });
  mount.innerHTML = '<svg viewBox="0 0 640 420"><g class="schematic-content"><g class="edges"></g><g class="nodes"></g></g></svg>';
  presentation.markSvg(mount, oldGraph);
  const oldRoot = mount.firstElementChild, oldInspect = mount.__ngbViewportInspect;
  const candidate = await presentation.stage([{ target: mount, workspace: { graph: { nodes: [], edges: [] }, scene: {
    bounds: nextBounds, readDisplayScene: () => ({ kind: "display-scene.v1", bounds: nextBounds, nodes: [], wireItems: [] })
  } } }], () => true, error => failures.push(error));
  assert.throws(() => candidate.install(), actual => actual === error);
  assert.deepEqual(failures, [error]);
  assert.equal(mount.firstElementChild, oldRoot);
  assert.equal(mount.dataset.renderBackend, "svg");
  assert.equal(mount.__ngbViewportInspect, oldInspect);
  assert.equal(presentation.backend(mount), "svg");
  assert.equal(presentation.isMounted(mount, oldGraph), true);
  assert.deepEqual(bridges.singleViewSession.readState().viewport, before.viewport);
  assert.deepEqual(bridges.singleViewSession.readState().viewportFrame, before.viewportFrame);
  assert.equal(disposed, 1);
});
