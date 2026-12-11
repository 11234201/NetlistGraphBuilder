import assert from "node:assert/strict";
import test from "node:test";
import { createAppState, resetDesignWorkspace } from "../../src/app/appState.js";
import { createWorkspacePresentation } from "../../src/app/workspace_presentation.js";
import { createWorkspaceViewportCommit } from "../../src/app/workspace_viewport_commit.js";
import { createWorkbenchViewportBridge } from "../../src/app/workbench_viewport_bridge.js";
import { createViewportFrame } from "../../src/foundation/viewport_frame.js";
import { createViewportProjection } from "../../src/foundation/viewport.js";
import { createSvgScene } from "../../src/render/svg_scene_renderer.js";
import { getViewportHost, registerViewportHost } from "../../src/ui/viewport_host.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { createWorkspaceSvgDom } from "../helpers/workspace_svg_dom.js";
import { createTestViewBridges } from "../helpers/view_session_bridges.js";
import { readWorkbenchViewportData, readWorkbenchViewContext } from "../../src/app/workbench_view_context.js";

const bounds = { x: 28.9, y: -48.1, width: 200000.2, height: 1000.2 };
const nextBounds = { x: -2100.1, y: -1300.7, width: 205000.4, height: 1800.9 };
const close = (left, right) => assert.ok(Math.abs(left - right) < 1e-8, `${left} != ${right}`);

function observers() {
  const mutations = [], sizes = [], frames = new Map(), timers = new Map();
  let token = 0;
  return {
    options: {
      MutationObserverClass: class {
        constructor(callback) { this.callback = callback; mutations.push(this); }
        observe(target, options) { Object.assign(this, { target, options, active: true }); }
        disconnect() { this.active = false; }
      },
      ResizeObserverClass: class {
        constructor(callback) { this.callback = callback; sizes.push(this); }
        observe() {} unobserve() {} disconnect() {}
      },
      requestFrame(callback) { const id = ++token; frames.set(id, callback); return id; },
      cancelFrame(id) { frames.delete(id); },
      windowTarget: {
        setTimeout(callback) { const id = ++token; timers.set(id, callback); return id; },
        clearTimeout(id) { timers.delete(id); }
      }
    },
    mount(target) { mutations.find(observer => observer.active && observer.target === target && observer.options.childList).callback(); },
    resize() { sizes.forEach(observer => observer.callback()); },
    flushFrames() { const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback()); },
    flushTimers() { const pending = [...timers.values()]; timers.clear(); pending.forEach(callback => callback()); }
  };
}

function harness(t, ids = ["single"]) {
  const dom = createWorkspaceSvgDom(), state = createAppState(), observer = observers();
  Object.assign(state, { document: { documentId: "mount-capture", sourceRevision: 7 }, currentModule: { name: "top" } });
  Object.assign(state.compare, { active: ids[0] !== "single", leftModuleName: "left-unit", rightModuleName: "right-unit" });
  const bridges = createTestViewBridges(state), log = createProcessLog(), calls = [], failures = [];
  const mounts = new Map(ids.map(id => [id, dom.createMount()]));
  const sideOf = target => [...mounts].find(([, mount]) => mount === target)?.[0];
  const readSession = id => id === "single" ? bridges.singleViewSession.readState() : bridges.compareViewSessions.readState(id);
  const dispatch = (id, command) => id === "single" ? bridges.singleViewSession.dispatch(command) : bridges.compareViewSessions.dispatch(id, command);
  const commitViewport = createWorkspaceViewportCommit({ readSingleViewSession: () => bridges.singleViewSession,
    readCompareViewSessions: () => bridges.compareViewSessions, sideOf: target => sideOf(target) === "single" ? null : sideOf(target) });
  let failTarget, failure;
  const presentation = createWorkspacePresentation({ readPreference: () => "svg",
    readViewportData(target) {
      const id = sideOf(target), side = id === "single" ? null : id;
      return readWorkbenchViewportData({ side, compareActive: state.compare.active,
        documentId: state.document.documentId, documentRevision: state.document.sourceRevision,
        unitId: side ? state.compare[`${side}ModuleName`] : state.currentModule?.name
      }, () => readSession(id));
    },
    commitViewportData(target, viewport, frame, options) {
      commitViewport(target, viewport, frame, options);
      if (target === failTarget && !options?.restore) throw failure;
    }
  });
  const graph = { nodes: [], edges: [], width: 220000, height: 2000 };
  const workspace = box => ({ graph, scene: createSvgScene({ kind: "svg-scene.v1", bounds: box, nodeCount: 0,
    edgeCount: 0, readNodes: () => [], readEdges: () => [] }) });
  function draw(target, box) {
    target.innerHTML = `<svg viewBox="${box.x} ${box.y} ${box.width} ${box.height}"><g class="schematic-content"></g></svg>`;
    const svg = target.firstElementChild;
    svg.dataset.sceneNodes = "1024";
    svg.getBoundingClientRect = () => { calls.push(sideOf(target)); return dom.rect; };
    return svg;
  }
  const initialCompareActive = state.compare.active;
  for (const [id, mount] of mounts) {
    state.compare.active = id !== "single";
    mount.getBoundingClientRect = () => { calls.push(id); return dom.rect; };
    dispatch(id, { type: "viewport.set", viewport: { x: 10, y: -20, scale: 1.25 }, viewportFrame: null, recordHistory: false });
    draw(mount, bounds);
    presentation.markSvg(mount, graph);
    presentation.prepareViewport(mount, workspace(bounds)).commit();
  }
  state.compare.active = initialCompareActive;
  const context = readWorkbenchViewContext(state, {
    mount: mounts.get("single"), leftMount: mounts.get("left"), rightMount: mounts.get("right"),
    moduleHierarchyCurrent: { textContent: "" }
  }, { viewport: { read: () => null }, context: () => ({}) });
  const emit = (level, phase, message, details) => { failures.push(details.error); log.append({ level, phase, message, details }); };
  const bridge = createWorkbenchViewportBridge({ ...observer.options, ...bridges,
    readViews: context.readViews,
    readCommittedViewportFrame: presentation.readCommittedViewportFrame,
    readContext: () => ({ documentId: state.document.documentId, documentRevision: state.document.sourceRevision }),
    logProcess: emit, applyTransform() {}, applyCompareTransforms() {}
  });
  t.after(() => bridge.dispose());
  const beforeHistory = state.viewHistory;
  return { dom, state, observer, bridges, log, calls, failures, mounts, presentation, bridge, graph, workspace,
    readSession, dispatch, draw, beforeHistory, emit,
    failOn(target, error) { failTarget = target; failure = error; },
    install(id, box = nextBounds) {
      const mount = mounts.get(id), camera = presentation.prepareViewport(mount, workspace(box));
      camera?.preflight();
      const svg = draw(mount, box);
      presentation.markSvg(mount, graph);
      camera?.commit();
      return svg;
    }
  };
}

test("retained Compare mounts do not read cleared sessions after returning to Single and replacing the design", t => {
  const h = harness(t, ["single", "left", "right"]);
  h.state.compare.active = true;
  h.install("left"); h.install("right");
  h.observer.mount(h.mounts.get("left"));
  const oldRoots = ["left", "right"].map(id => h.mounts.get(id).firstElementChild);

  h.state.compare.active = false;
  resetDesignWorkspace(h.state, () => h.bridges.singleViewSession.resetNavigation());
  h.bridges.compareViewSessions.resetState();
  h.state.document = { documentId: "replacement-document", sourceRevision: 8 };
  h.state.currentModule = { name: "replacement-unit" };
  h.install("single");
  const before = h.readSession("single");
  h.calls.length = 0;
  assert.doesNotThrow(() => h.observer.mount(h.mounts.get("single")));
  assert.deepEqual(h.calls.filter(id => id === "single"), [], "active mount still reuses its committed dimensions");
  assert.equal(h.readSession("single"), before);
  for (const [index, id] of ["left", "right"].entries()) {
    assert.equal(h.mounts.get(id).firstElementChild, oldRoots[index], "hidden DOM remains retained");
    assert.equal(h.bridges.viewSessions.get(`compare:${id}`), null, "capture must not create a hidden session");
  }
  assert.equal(h.log.size, 0, "an inactive view is expected, not a capture failure");

  Object.assign(h.state.compare, { active: true, leftModuleName: "replacement-left", rightModuleName: "replacement-right" });
  for (const id of ["left", "right"]) h.install(id);
  h.calls.length = 0;
  for (const id of ["left", "right"]) h.observer.mount(h.mounts.get(id));
  assert.deepEqual(h.calls.filter(id => id !== "single"), [], "reopened Compare mounts reuse fresh references");
  assert.equal(h.bridges.viewSessions.get("compare:left").unitId, "replacement-left");
  assert.equal(h.bridges.viewSessions.get("compare:right").unitId, "replacement-right");
  h.state.compare.active = false;
  assert.doesNotThrow(() => h.observer.mount(h.mounts.get("single")));
  assert.equal(h.log.size, 0);
});

test("inactive viewport queries preserve context without reading sessions; active failures still propagate", () => {
  const error = new Error("active canonical state failed", { cause: new Error("state source failed") });
  for (const [side, compareActive] of [["left", false], ["right", false], [null, true]]) {
    const data = readWorkbenchViewportData({ side, compareActive, documentId: "new-document", documentRevision: 3,
      unitId: null }, () => { throw error; });
    assert.equal(data.isDisplayed, false);
    assert.equal(data.context.documentId, "new-document");
    assert.equal(data.context.sessionId, side ? `compare:${side}` : "single:primary");
  }
  assert.throws(() => readWorkbenchViewportData({ side: "left", compareActive: true }, () => { throw error; }), actual => actual === error);
  const domainViews = [{ id: "aig:test", mount: {}, viewport: { x: 0, y: 0, scale: 1 } }];
  const context = readWorkbenchViewContext({}, {}, { viewport: { read: () => domainViews } });
  assert.equal(context.readViews(), domainViews, "domain-owned viewport projection retains priority");
});

for (const ids of [["single"], ["left", "right"]]) test(`managed ${ids.join("/")} mount capture reuses the atomic frame; real resize still measures and preserves mapping`, t => {
  const h = harness(t, ids);
  for (const id of ids) {
    const svg = h.install(id);
    // Browser SVG viewBox uses Float32; that lossy value must not be used to
    // decide whether the presentation owner's canonical frame matches.
    for (const key of ["x", "y", "width", "height"]) svg.viewBox.baseVal[key] = Math.fround(svg.viewBox.baseVal[key]);
  }
  const before = new Map(ids.map(id => [id, h.readSession(id)]));
  h.calls.length = 0;
  for (const id of ids) h.observer.mount(h.mounts.get(id));
  assert.deepEqual(h.calls, [], "childList delivery must not cause another synchronous layout read");
  assert.equal(h.state.viewHistory, h.beforeHistory);
  assert.equal(h.log.size, 0);
  for (const id of ids) assert.equal(h.readSession(id), before.get(id), "capture never dispatches a camera command");
  h.dom.rect.width = 700;
  h.observer.resize(); h.observer.flushFrames(); h.observer.flushTimers();
  assert.ok(h.calls.length >= ids.length, "a genuine ResizeObserver must read the new container");
  for (const id of ids) {
    const previous = before.get(id), result = h.readSession(id), box = getViewportHost(h.mounts.get(id)).getContentBounds();
    const oldProjection = createViewportProjection(previous.viewportFrame.viewportSize, box, previous.viewport);
    const nextProjection = createViewportProjection(h.dom.rect, box, result.viewport);
    close(oldProjection.scale, nextProjection.scale);
    const oldCenter = oldProjection.screenToScene(500, 300), nextCenter = nextProjection.screenToScene(350, 300);
    close(oldCenter.x, nextCenter.x); close(oldCenter.y, nextCenter.y);
    assert.equal(result.computationRevision, previous.computationRevision);
  }
  assert.equal(h.state.viewHistory, h.beforeHistory);
});

test("equal-valued new canonical frames from pan/zoom do not invalidate the committed reference", t => {
  const h = harness(t), mount = h.mounts.get("single");
  const before = h.readSession("single");
  h.dispatch("single", { type: "viewport.set", viewport: { x: 0, y: 0, scale: 1 },
    viewportFrame: createViewportFrame(before.viewportFrame.viewBox, before.viewportFrame.viewportSize), recordHistory: false });
  assert.notEqual(h.readSession("single").viewportFrame, before.viewportFrame);
  h.calls.length = 0;
  h.observer.mount(mount);
  assert.deepEqual(h.calls, []);
  assert.equal(h.log.size, 0);
});

for (const kind of ["pending-fit", "legacy", "changed-frame", "unmanaged-svg", "progressive-before-commit", "replaced-host"]) {
  test(`${kind} mount capture keeps the measured fallback without error noise`, t => {
    const h = harness(t), mount = h.mounts.get("single"), session = h.readSession("single");
    if (kind === "pending-fit") h.dispatch("single", { type: "viewport.set", viewport: session.viewport, viewportFrame: null });
    if (kind === "legacy") h.bridges.singleViewSession.importViewport({ transform: session.viewport });
    if (kind === "changed-frame") h.dispatch("single", { type: "viewport.set", viewport: session.viewport,
      viewportFrame: createViewportFrame(nextBounds, h.dom.rect) });
    if (kind === "unmanaged-svg" || kind === "progressive-before-commit") h.draw(mount, bounds);
    if (kind === "progressive-before-commit") h.presentation.markSvg(mount, h.graph);
    if (kind === "replaced-host") {
      const old = getViewportHost(mount);
      t.after(registerViewportHost(mount, { ...old }));
    }
    h.calls.length = 0;
    const before = h.readSession("single");
    h.observer.mount(mount);
    assert.ok(h.calls.length > 0);
    assert.equal(h.readSession("single"), before);
    assert.equal(h.log.size, 0);
  });
}

test("zero-sized initial mount defers frame creation and real zero-size resize never commits", t => {
  const h = harness(t), mount = h.mounts.get("single");
  h.dom.rect.width = 0;
  assert.equal(h.presentation.prepareViewport(mount, h.workspace(nextBounds)), null);
  h.draw(mount, nextBounds); h.presentation.markSvg(mount, h.graph);
  h.calls.length = 0;
  const before = h.readSession("single");
  h.observer.mount(mount);
  assert.ok(h.calls.length > 0);
  h.observer.resize(); h.observer.flushFrames(); h.observer.flushTimers();
  assert.equal(h.readSession("single"), before);
  assert.equal(h.log.size, 0);
});

test("explicit refresh measures even a matching committed frame", t => {
  const h = harness(t);
  h.calls.length = 0;
  h.bridge.refresh();
  assert.ok(h.calls.length > 0);
});

test("cancelled and failed Compare candidates keep the old DOM/frame reference atomically", async t => {
  const h = harness(t, ["left", "right"]), before = new Map();
  for (const [id, mount] of h.mounts) before.set(id, { root: mount.firstElementChild, session: h.readSession(id) });
  let current = true;
  const sides = [...h.mounts].map(([id, target]) => ({ side: id, target, workspace: h.workspace(nextBounds) }));
  const cancelled = await h.presentation.stage(sides, () => current, error => assert.fail(error.message));
  current = false;
  assert.equal(cancelled.install(), false);
  current = true;
  const error = new Error("right camera failed", { cause: new Error("original drawing failure") }), failures = [];
  h.failOn(h.mounts.get("right"), error);
  const failed = await h.presentation.stage(sides, () => current, actual => failures.push(actual));
  assert.throws(() => failed.install(), actual => actual === error);
  assert.deepEqual(failures, [error]);
  for (const [id, mount] of h.mounts) {
    assert.equal(mount.firstElementChild, before.get(id).root);
    assert.deepEqual(h.readSession(id).viewport, before.get(id).session.viewport);
    assert.deepEqual(h.readSession(id).viewportFrame, before.get(id).session.viewportFrame);
    assert.equal(h.presentation.readCommittedViewportFrame(mount, mount.firstElementChild), h.readSession(id).viewportFrame);
  }
  h.calls.length = 0;
  h.observer.mount(h.mounts.get("left")); h.observer.mount(h.mounts.get("right"));
  assert.deepEqual(h.calls, []);
  assert.equal(h.log.size, 0);
});

test("frame read failures retain the snapshot, propagate the original error once, and preserve details/JSONL context", t => {
  const h = harness(t), observer = observers(), mount = h.mounts.get("single");
  const error = new Error("committed camera read failed", { cause: new Error("canonical read failed") });
  const bridge = createWorkbenchViewportBridge({ ...observer.options, ...h.bridges,
    readViews: () => [{ id: "single", mount, viewport: h.readSession("single").viewport }],
    readCommittedViewportFrame() { throw error; },
    readContext: () => ({ documentId: "current-doc", documentRevision: 42 }), logProcess: h.emit
  });
  t.after(() => bridge.dispose());
  const before = h.readSession("single");
  for (let index = 0; index < 2; index++) assert.throws(() => observer.mount(mount), actual => actual === error);
  assert.deepEqual(h.failures, [error]);
  assert.equal(h.readSession("single"), before);
  const [entry] = h.log.entries();
  assert.equal(entry.details.operation, "viewport.resize.capture");
  assert.equal(entry.details.code, "viewport.capture-failed");
  assert.equal(entry.details.documentId, "current-doc");
  assert.equal(entry.details.documentRevision, 42);
  assert.equal(entry.details.view, "single");
  assert.equal(entry.details.sessionId, "single:primary");
  assert.equal(entry.details.outcome, "retained-viewport");
  assert.equal(entry.details.error.stack, error.stack);
  assert.equal(entry.details.error.cause.message, error.cause.message);
  assert.deepEqual(JSON.parse(h.log.toJsonLines()).details, entry.details);
});

test("Compare frame read diagnostics stay on their owning document/side and a failed sink cannot mask the error", t => {
  const h = harness(t, ["left", "right"]), observer = observers();
  const error = new Error("right reference read failed"), records = [];
  const bridge = createWorkbenchViewportBridge({ ...observer.options, ...h.bridges,
    readViews: () => [...h.mounts].map(([id, mount]) => ({ id, mount, viewport: h.readSession(id).viewport })),
    readCommittedViewportFrame(target, identity) {
      if (target === h.mounts.get("right")) throw error;
      return h.presentation.readCommittedViewportFrame(target, identity);
    },
    readContext: () => ({ documentId: "compare-doc", documentRevision: 8 }),
    logProcess(_level, _phase, _message, details) { records.push(details); throw new Error("sink unavailable"); }
  });
  t.after(() => bridge.dispose());
  assert.throws(() => observer.mount(h.mounts.get("right")), actual => actual === error);
  assert.equal(records.length, 1);
  assert.equal(records[0].error, error);
  assert.equal(records[0].documentId, "compare-doc");
  assert.equal(records[0].view, "compare");
  assert.equal(records[0].side, "right");
  assert.equal(records[0].sessionId, "compare:right");
});

test("reused capture errors are reported again for another document revision or Compare side", t => {
  const h = harness(t, ["left", "right"]), observer = observers();
  const error = new Error("shared reference failure");
  let side = "left", documentId = "doc-a", documentRevision = 1;
  const bridge = createWorkbenchViewportBridge({ ...observer.options, ...h.bridges,
    readViews: () => [{ id: side, mount: h.mounts.get(side), viewport: h.readSession(side).viewport }],
    readCommittedViewportFrame() { throw error; },
    readContext: () => ({ documentId, documentRevision }), logProcess: h.emit
  });
  t.after(() => bridge.dispose());
  const capture = () => assert.throws(() => observer.mount(h.mounts.get(side)), actual => actual === error);
  capture(); capture();
  documentId = "doc-b"; capture(); capture();
  documentRevision = 2; capture(); capture();
  side = "right"; bridge.refresh(); capture(); capture();
  assert.deepEqual(h.log.entries().map(entry => [entry.details.documentId, entry.details.documentRevision, entry.details.side]),
    [["doc-a", 1, "left"], ["doc-b", 1, "left"], ["doc-b", 2, "left"], ["doc-b", 2, "right"]]);
  assert.deepEqual(h.failures, [error, error, error, error]);
});
