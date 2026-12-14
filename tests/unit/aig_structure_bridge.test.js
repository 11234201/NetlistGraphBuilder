import test from "node:test";
import assert from "node:assert/strict";
import { createAigStructureBridge } from "../../src/app/aig_structure_bridge.js";
import { createRemoteAigNavigation } from "../../src/app/remote_aig_navigation.js";
import { svgElement } from "../../src/render/svg_scene_renderer.js";
import { createDocumentStore } from "../../src/application/document_store.js";
import { createViewSessionStore } from "../../src/application/view_session_store.js";
import { createArtifactStore } from "../../src/application/artifact_store.js";
import { createJobCoordinator } from "../../src/application/job_coordinator.js";
import { createDocumentEnvelope } from "../../src/contracts/document.js";

async function harness(t, results, detailNodes = [], { logProcess, onResultCommand, run = async () => ({ status: "complete" }) } = {}) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
  Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: () => 0 });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "requestAnimationFrame", previous); else delete globalThis.requestAnimationFrame; });
  const documents = createDocumentStore(), sessions = createViewSessionStore();
  const jobs = createJobCoordinator({ documents, sessions, artifacts: createArtifactStore() });
  const document = documents.open(createDocumentEnvelope({ domainId: "fixture", documentId: "bridge", sourceRevision: 1, source: { name: "bridge", kind: "text" }, model: {} }));
  const session = sessions.create({ sessionId: "bridge", documentId: document.documentId, domainId: "fixture", unitId: "whole" });
  const query = { get: (id) => results.find((result) => result.id === id),
    list: (category, type) => results.filter((result) => result.category === category && (category !== "block" || type === "all" || type === result.kind)) };
  const feature = { createAnalysisService: () => ({ run,
    detail: async ({ id }) => ({ id, status: "complete", nodeIds: detailNodes }), dispose() {} }), queryAnalysis: () => query,
    analysisPresentation: (_workspace, view) => ({ nodeRoles: new Map((view.detail?.nodeIds || []).map((id) => [id, "path"])) }) };
  let workspace = { document, sessionId: session.sessionId, feature, analysisScopeId: "whole", analysisScopeLabel: "whole", positionedNodes: new Map([
    ["s", { x: 0, y: 0, width: 20, height: 20 }], ["t", { x: 40, y: 40, width: 20, height: 20 }],
    ["extra", { x: 1000, y: 500, width: 20, height: 20 }]
  ]) };
  const panel = { selectedId: null, category: "block", type: "xor", page: 0 }, focused = [];
  const bridge = createAigStructureBridge({ jobs, logProcess, onResultCommand, mount: { querySelector: () => null }, readWorkspace: () => workspace,
    readPanelState: () => panel, readPolicy: () => ({}), renderPanels() {}, persist() {}, focus: (bounds) => focused.push(bounds) });
  t.after(() => bridge.dispose());
  bridge.attach(workspace, new Map()); bridge.action({ aigAnalysisAction: "run" });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await settle();
  function rebind(changes) {
    workspace = { ...workspace, ...changes };
    bridge.attach(workspace, new Map());
  }
  return { bridge, panel, focused, settle, feature, rebind };
}

test("locate includes highlighted path-union nodes outside the two witness paths", async (t) => {
  const result = { id: "pair", category: "reconvergence", paths: [{ nodeIds: ["s", "t"] }, { nodeIds: ["s", "t"] }] };
  const f = await harness(t, [result], ["s", "t", "extra"]);
  f.bridge.choose(result.id); await f.settle();
  assert.equal(f.bridge.locate(), true);
  assert.deepEqual(f.focused.at(-1), { x: 0, y: 0, width: 1020, height: 520 });
});

test("following a related result reveals its actual page after changing the filter", async (t) => {
  const results = Array.from({ length: 250 }, (_, i) => ({ id: `block:${i}`, category: "block", kind: i === 150 ? "mux" : "xor" }));
  const f = await harness(t, results);
  f.bridge.choose("block:150");
  assert.equal(f.panel.type, "all"); assert.equal(f.panel.page, 1);
  f.bridge.choose("block:249"); assert.equal(f.panel.page, 2);
});

test("only explicit result selection and clearing supersede pending view selections", async t => {
  const pair = { id: "pair", category: "reconvergence" };
  let revision = 0;
  const f = await harness(t, [pair], ["s", "t"], { onResultCommand() { revision++; } });
  f.bridge.action({ aigAnalysisSelect: "missing" });
  f.bridge.action({ aigAnalysisAction: "clear" });
  assert.equal(revision, 0);
  f.bridge.action({ aigAnalysisSelect: pair.id });
  assert.equal(revision, 1);
  await f.settle();
  f.bridge.refresh();
  f.rebind({});
  assert.equal(revision, 1, "detail completion and presentation do not advance the revision");
  f.bridge.action({ aigAnalysisAction: "clear" });
  assert.equal(revision, 2);
  await f.bridge.selectResult(pair.id);
  assert.equal(revision, 3, "remote result selections share the same command boundary");
});

test("a presentation failure keeps the analysis, logs the original cause once and resets after recovery", async t => {
  const errors = [], result = { id: "block:x", category: "block", kind: "xor" };
  const f = await harness(t, [result], [], { logProcess(...args) {
    errors.push(args);
    throw new Error("unavailable log sink");
  } });
  const failure = new Error("failed overlay", { cause: new Error("missing SVG group") });
  const original = f.feature.analysisPresentation;
  f.feature.analysisPresentation = () => { throw failure; };
  await f.bridge.choose(result.id);
  f.bridge.refresh();
  assert.equal(f.bridge.view().status, "complete");
  assert.equal(f.bridge.resultId(), result.id);
  const view = { selectedId: "s", analysisResultId: f.bridge.resultId() };
  const zooms = [];
  const navigate = createRemoteAigNavigation({ navigation: {
    read: () => view,
    zoom(...args) { zooms.push(args); return f.bridge.locate(); }
  } });
  await assert.rejects(navigate({ name: "selection zoom", args: [], opts: {} }, view), { code: "OUTSIDE_VIEW" });
  assert.deepEqual(zooms, [[]], "the retained object is never a fallback zoom target");
  assert.equal(view.selectedId, "s");
  assert.equal(f.bridge.resultId(), result.id);
  assert.deepEqual(f.focused, []);
  assert.equal(errors.length, 1);
  const [level, phase, , details] = errors[0];
  assert.equal(level, "error");
  assert.equal(phase, "graph");
  assert.equal(details.error, failure);
  assert.equal(details.operation, "aig.structure.present");
  assert.equal(details.code, "aig.structure.presentation.failed");
  assert.equal(details.sessionId, "bridge");
  assert.equal(details.documentId, "bridge");
  assert.equal(details.documentRevision, 1);
  assert.equal(details.viewScopeId, "whole");
  assert.equal(details.resultId, result.id);
  f.feature.analysisPresentation = original;
  f.bridge.refresh();
  f.feature.analysisPresentation = () => { throw failure; };
  f.bridge.refresh();
  assert.equal(errors.length, 2);
});

test("deferred AIG labels log once per failure, retry the same map and ignore retired frames", t => {
  const frames = [], errors = [], installed = new Set();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
  globalThis.requestAnimationFrame = callback => frames.push(callback);
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "requestAnimationFrame", previous);
    else delete globalThis.requestAnimationFrame;
  });
  const failure = new Error("failed label", { cause: new Error("SVG unavailable") });
  let broken = true;
  const labels = new Map(Array.from({ length: 101 }, (_, index) => ["n" + index, svgElement("g")]));
  const elements = new Map([...labels.keys()].map(id => [id, {
    querySelector() { return { remove() { installed.delete(id); } }; },
    insertAdjacentHTML() {
      if (broken && id === "n100") throw failure;
      installed.add(id);
    }
  }]));
  const presentation = { labels, nodeRoles: new Map(), edgeRoles: new Map() };
  const workspace = { document: { documentId: "aig", sourceRevision: 7, domainId: "aig" }, sessionId: "session",
    analysisScopeLabel: "whole", feature: { analysisPresentation: () => presentation } };
  const bridge = createAigStructureBridge({
    mount: { querySelector: () => ({ setAttribute() {} }) }, readWorkspace: () => workspace,
    readPanelState: () => ({}), readPolicy: () => ({}),
    logProcess(...args) { errors.push(args); throw new Error("failed sink"); }
  });
  t.after(() => bridge.dispose());
  bridge.attach(workspace, elements);
  assert.equal(installed.size, 100);
  assert.equal(frames.length, 1, "successive refreshes do not queue concurrent batches");
  frames.shift()();
  bridge.refresh();
  frames.shift()();
  assert.equal(errors.length, 1);
  const [level, phase, , details] = errors[0];
  assert.equal(level, "error");
  assert.equal(phase, "graph");
  assert.equal(details.error, failure);
  assert.equal(details.operation, "aig.structure.labels");
  assert.equal(details.code, "aig.structure.labels.failed");
  assert.equal(details.nodeId, "n100");
  assert.equal(details.documentRevision, 7);
  assert.equal(details.viewScopeId, "whole");
  assert.equal(details.sessionId, "session");
  broken = false;
  bridge.refresh();
  frames.shift()();
  assert.equal(installed.size, 101);
  bridge.refresh();
  assert.equal(frames.length, 0, "a successful label map is reused");
  broken = true;
  presentation.labels = new Map();
  bridge.refresh();
  frames.shift()();
  assert.equal(installed.size, 0);
  presentation.labels = labels;
  bridge.refresh();
  frames.shift()();
  assert.equal(errors.length, 2, "recovery ends de-duplication");
  bridge.refresh();
  bridge.attach({ ...workspace, searchFirst: true }, new Map());
  frames.shift()();
  assert.equal(errors.length, 2);
  assert.equal(frames.length, 0);
});

test("equivalent relayout preserves the current result while Search-first retires it and any pending run", async t => {
  let finish, count = 0;
  const errors = [], result = { id: "block:x", category: "block", kind: "xor" };
  const f = await harness(t, [result], [], { logProcess: (...args) => errors.push(args),
    run: () => ++count === 1 ? { status: "complete" } : new Promise(resolve => { finish = resolve; }) });
  await f.bridge.choose(result.id);
  f.rebind({ analysisScopeLabel: "whole · Show Path" });
  assert.equal(count, 1);
  assert.equal(f.bridge.resultId(), result.id);
  f.bridge.action({ aigAnalysisAction: "run" });
  await f.settle();
  assert.equal(f.bridge.resultId(), null, "pending saved result does not own commands");
  f.rebind({ searchFirst: true, analysisScopeId: "search-first" });
  finish({ status: "complete" });
  await f.settle();
  assert.equal(f.bridge.view().status, "unavailable");
  assert.equal(f.panel.selectedId, null);
  assert.equal(f.bridge.view().query, null);
  assert.equal(count, 2);
  assert.deepEqual(errors, []);
});

test("a failed refresh cannot reactivate an obsolete saved result on the next run", async t => {
  const failure = new Error("worker unavailable"), errors = [];
  let fail = false;
  const result = { id: "block:x", category: "block", kind: "xor" };
  const f = await harness(t, [result], [], { logProcess: (...args) => errors.push(args),
    run() { if (fail) throw failure; return { status: "complete" }; } });
  await f.bridge.choose(result.id);
  fail = true;
  await assert.rejects(f.bridge.run(), error => error === failure);
  assert.equal(f.panel.selectedId, null);
  assert.equal(f.bridge.view().status, "error");
  assert.equal(errors.length, 1);
  assert.equal(errors[0][3].error, failure);
  assert.equal(errors[0][3].operation, "reconvergence.run");
  fail = false;
  await f.bridge.run();
  assert.equal(f.bridge.resultId(), null);
});
