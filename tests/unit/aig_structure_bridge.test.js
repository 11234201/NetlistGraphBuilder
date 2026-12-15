import test from "node:test";
import assert from "node:assert/strict";
import { createAigStructureBridge } from "../../src/app/aig_structure_bridge.js";
import { createAigInspectionCommands } from "../../src/app/aig_inspection_commands.js";
import { createRemoteAigNavigation } from "../../src/app/remote_aig_navigation.js";
import { svgElement } from "../../src/render/svg_scene_renderer.js";
import { createDocumentStore } from "../../src/application/document_store.js";
import { createViewSessionStore } from "../../src/application/view_session_store.js";
import { createArtifactStore } from "../../src/application/artifact_store.js";
import { createJobCoordinator } from "../../src/application/job_coordinator.js";
import { createDocumentEnvelope } from "../../src/contracts/document.js";

async function harness(t, results, detailNodes = [], { logProcess, onResultCommand, onResultView, positionList, renderPanels = () => {},
  run = async () => ({ status: "complete" }),
  detail = async ({ id }) => ({ id, status: "complete", nodeIds: detailNodes }) } = {}) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
  Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: () => 0 });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "requestAnimationFrame", previous); else delete globalThis.requestAnimationFrame; });
  const documents = createDocumentStore(), sessions = createViewSessionStore();
  const jobs = createJobCoordinator({ documents, sessions, artifacts: createArtifactStore() });
  const document = documents.open(createDocumentEnvelope({ domainId: "fixture", documentId: "bridge", sourceRevision: 1, source: { name: "bridge", kind: "text" }, model: {} }));
  const session = sessions.create({ sessionId: "bridge", documentId: document.documentId, domainId: "fixture", unitId: "whole" });
  const query = { get: (id) => results.find((result) => result.id === id),
    list: (category, type) => results.filter((result) => result.category === category && (category !== "block" || type === "all" || type === result.kind)) };
  const feature = { createAnalysisService: () => ({ run, detail, dispose() {} }), queryAnalysis: () => query,
    analysisPresentation: (_workspace, view) => ({ nodeRoles: new Map((view.detail?.nodeIds || []).map((id) => [id, "path"])) }) };
  let workspace = { document, sessionId: session.sessionId, feature, analysisScopeId: "whole", analysisScopeLabel: "whole", positionedNodes: new Map([
    ["s", { x: 0, y: 0, width: 20, height: 20 }], ["t", { x: 40, y: 40, width: 20, height: 20 }],
    ["extra", { x: 1000, y: 500, width: 20, height: 20 }]
  ]) };
  const panel = { selectedId: null, category: "block", type: "xor", page: 0 }, focused = [];
  const bridge = createAigStructureBridge({ jobs, logProcess, onResultCommand, onResultView, positionList, mount: { querySelector: () => null }, readWorkspace: () => workspace,
    readPanelState: () => panel, readPolicy: () => ({}), renderPanels, persist() {}, focus: (bounds) => focused.push(bounds) });
  t.after(() => bridge.dispose());
  bridge.attach(workspace, new Map()); bridge.action({ aigAnalysisAction: "run" });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await settle();
  function rebind(changes) {
    workspace = { ...workspace, ...changes };
    bridge.attach(workspace, new Map());
  }
  const panels = { navigator: {}, analysis: panel };
  const execute = createAigInspectionCommands({ read: () => workspace, readPanels: () => panels,
    structure: bridge, panelEvent: data => bridge.action(data), renderPanels() {}, persist() {} });
  return { bridge, panel, focused, settle, feature, rebind, execute };
}

test("locate includes highlighted path-union nodes outside the two witness paths", async (t) => {
  const result = { id: "pair", category: "reconvergence", paths: [{ nodeIds: ["s", "t"] }, { nodeIds: ["s", "t"] }] };
  const f = await harness(t, [result], ["s", "t", "extra"]);
  f.bridge.choose(result.id); await f.settle();
  assert.equal(f.bridge.locate(), true);
  assert.deepEqual(f.focused.at(-1), { x: 0, y: 0, width: 1020, height: 520 });
});

test("one synchronous commit precedes each explicit result transition, and background updates do not open drawers", async t => {
  const trace = [];
  const { bridge, settle } = await harness(t, [
    { id: "block", category: "block", kind: "xor" }, { id: "pair", category: "reconvergence" }
  ], ["s", "t"], {
    renderPanels: () => trace.push("render"), onResultView: open => trace.push(open ? "open" : "return"),
    run({ onProgress }) { onProgress({ stage: "blocks" }); onProgress({ stage: "reconvergence" }); return { status: "complete" }; }
  });
  assert.deepEqual(trace.splice(0), ["render", "render"], "only running and complete affect visible panels");
  bridge.choose("block");
  assert.deepEqual(trace.splice(0), ["render", "open"]);
  bridge.choose("pair");
  assert.deepEqual(trace.splice(0), ["render", "open"]);
  await settle();
  assert.deepEqual(trace.splice(0), ["render"], "the union settles in place");
  bridge.action({ aigAnalysisAction: "clear" });
  assert.deepEqual(trace.splice(0), ["render", "return"]);
  await bridge.selectResult("pair");
  assert.deepEqual(trace.splice(0), ["render", "open"], "cached detail publishes once");
  bridge.clearSelection();
  assert.deepEqual(trace, [], "ordinary object selection owns its final panel render");
  bridge.action({ aigAnalysisAction: "clear" });
  assert.deepEqual(trace, [], "no return event without an active result");
});

test("following a related result reveals its actual page after changing the filter", async (t) => {
  const results = Array.from({ length: 250 }, (_, i) => ({ id: `block:${i}`, category: "block", kind: i === 150 ? "mux" : "xor" }));
  const actions = [];
  const f = await harness(t, results, [], { positionList: (...args) => actions.push(args) });
  f.bridge.action({ aigAnalysisSelect: "block:150", aigRelated: "" });
  assert.equal(f.panel.type, "all"); assert.equal(f.panel.page, 1);
  assert.deepEqual(actions.splice(0), [["analysis-block"]]);
  f.bridge.choose("block:249"); assert.equal(f.panel.page, 2);
  assert.deepEqual(actions, [], "selecting a visible result preserves the current reading position");
  const resultsPage = number => f.execute({ name: "analysis results", args: ["block"], opts: { "page-number": number } });
  await resultsPage(2);
  assert.deepEqual(actions.splice(0), [["analysis-block", { index: 100 }]]);
  await assert.rejects(resultsPage(4), { code: "PAGE_OUT_OF_RANGE" });
  assert.deepEqual(actions, []);
});

test("revealing a filtered result keeps its pages and restores the object's independent related lists on return", async t => {
  const blocks = Array.from({ length: 102 }, (_, i) => ({ id: "b" + i, category: "block", kind: i === 101 ? "mux" : "xor" }));
  let selections = 0;
  const { bridge, panel, execute } = await harness(t, blocks, [], { onResultCommand() { selections++; } });
  const page = (list, number) => execute({ name: "ui page", args: [list, number], opts: {} });
  await page("analysis-related-block", 2);
  bridge.action({ aigPage: "2", aigPageTarget: "analysis-related-reconvergence" });
  assert.deepEqual(panel.objectRelatedPages, { block: 1, reconvergence: 2 });
  await bridge.selectResult("b101");
  await page("analysis-related-block", 3);
  await page("analysis-details", 2);
  bridge.action({ aigAnalysisSection: "taps" });
  assert.equal(panel.detailPage, 0);
  await page("analysis-details", 4);
  await execute({ name: "analysis results", args: ["blocks"], opts: { type: "xor" } });
  assert.equal(panel.type, "xor");
  assert.equal(panel.page, 0);
  assert.equal(bridge.resultId(), "b101");
  bridge.action({ aigAnalysisAction: "reveal" });
  assert.equal(panel.type, "all");
  assert.equal(panel.page, 1);
  bridge.action({ aigAnalysisCategory: "reconvergence" });
  assert.equal(panel.page, 0);
  bridge.action({ aigAnalysisCategory: "block" });
  assert.equal(panel.page, 1);
  assert.equal(panel.detailSection, "taps");
  assert.equal(panel.detailPage, 3);
  assert.deepEqual(panel.resultRelatedPages, { block: 2 });
  bridge.action({ aigAnalysisSection: "uses" });
  assert.equal(panel.detailPage, 1);
  assert.equal(selections, 1, "browsing never reselects the result");
  await bridge.selectResult("b1");
  assert.equal(panel.detailPage, 0);
  assert.deepEqual(panel.detailPages, {});
  assert.deepEqual(panel.resultRelatedPages, {});
  bridge.action({ aigAnalysisAction: "clear" });
  assert.deepEqual(panel.objectRelatedPages, { block: 1, reconvergence: 2 });
});

test("remote detail pages share the visible section, and only explicit retry repeats a failed detail", async t => {
  const path = prefix => ({ nodeIds: Array.from({ length: 102 }, (_, i) => prefix + i), edgeIds: Array(101).fill(prefix) });
  const pair = { id: "pair", category: "reconvergence", paths: [path("a"), path("b")] };
  const failure = new Error("union worker unavailable"), logs = [], positions = [];
  let runs = 0, attempts = 0, renders = 0;
  const { bridge, panel, execute, settle } = await harness(t, [pair], [], {
    positionList(...args) { positions.push(args); },
    renderPanels() { renders++; },
    logProcess(...args) { logs.push(args); },
    run() { runs++; return { status: "complete" }; },
    detail({ id }) {
      if (++attempts === 1) throw failure;
      return { id, status: "complete", nodeIds: path("u").nodeIds };
    }
  });
  const detail = (section, page = 2) => execute({ name: "analysis detail", args: [pair.id], opts: { section, "page-number": page } });
  renders = 0;
  const pending = detail("path-a");
  assert.equal(renders, 1, "the first synchronous render already shows the requested witness page");
  assert.equal(panel.detailPage, 1);
  const first = await pending;
  assert.deepEqual(positions.splice(0), [["analysis-reconvergence"], ["detail-path-a", { index: 100 }]]);
  assert.deepEqual(first.entries.map(item => item.nodeId), ["a100", "a101"]);
  assert.equal(bridge.resultId(), pair.id, "witness selection completes independently of the union");
  await settle();
  assert.equal(bridge.view().detailStatus, "error");
  assert.equal(logs.length, 1);
  assert.equal(logs[0][3].error, failure);
  assert.equal(logs[0][3].operation, "reconvergence.detail");
  assert.equal(logs[0][3].resultId, pair.id);
  const b = await detail("path-b");
  assert.deepEqual(positions.splice(0), [["detail-path-b", { index: 100 }]]);
  assert.deepEqual(b.entries.map(item => item.nodeId), ["b100", "b101"]);
  assert.equal(panel.detailSection, "path-b");
  assert.equal(panel.detailPage, 1);
  await assert.rejects(detail("path-a", 3), { code: "PAGE_OUT_OF_RANGE" });
  await assert.rejects(detail("union"), { code: "ANALYSIS_UNAVAILABLE" });
  assert.deepEqual(positions, []);
  bridge.action({ aigAnalysisAction: "reveal" });
  assert.equal(panel.detailSection, "path-b");
  assert.equal(attempts, 1);
  bridge.action({ aigAnalysisAction: "retry-detail" });
  await settle();
  assert.deepEqual((await detail("union")).entries, ["u100", "u101"]);
  assert.equal(panel.detailSection, "union");
  assert.equal(panel.detailPage, 1);
  assert.equal(attempts, 2);
  assert.equal(runs, 1);
  assert.equal(logs.length, 1);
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
