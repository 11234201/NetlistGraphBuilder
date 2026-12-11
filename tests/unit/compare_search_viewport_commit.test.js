import assert from "node:assert/strict";
import test from "node:test";
import { createAppState } from "../../src/app/appState.js";
import { createCompareWorkspaceController } from "../../src/app/compare_workspace_controller.js";
import { createCompareViewSessionBridge } from "../../src/app/compare_view_session_bridge.js";
import { createSingleViewSessionBridge } from "../../src/app/single_view_session_bridge.js";
import { createCompareSearchNavigation } from "../../src/app/compare_search_navigation.js";
import { createWorkbenchSearchScope } from "../../src/app/workbench_search_scope.js";
import { createHistoryController } from "../../src/app/history_controller.js";
import { createCompareWorkspaceIdentity } from "../../src/app/workspace_identity.js";
import { prepareCompareWorkspace } from "../../src/app/compareWorkspace.js";
import { prepareWorkspaceViewport } from "../../src/app/workspace_viewport.js";
import { createViewSessionStore } from "../../src/application/view_session_store.js";
import { createDocumentStore } from "../../src/application/document_store.js";
import { createDocumentEnvelope } from "../../src/contracts/document.js";
import { createArtifactStore } from "../../src/application/artifact_store.js";
import { createJobCoordinator } from "../../src/application/job_coordinator.js";
import { createWorkspaceExecution } from "../../src/application/workspace_execution.js";
import { createRenderGeneration } from "../../src/render/renderGeneration.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

async function fixture() {
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  state.currentSource = ["left", "right"].map(name => `module ${name}(input p,branch,output y,other);
    wire n; BUF shared(.A(p),.Y(n)); BUF chain(.A(n),.Y(y));
    BUF isolated(.A(branch),.Y(other)); endmodule`).join("\n");
  state.design = parseVerilog(state.currentSource); state.currentModule = state.design.modules[0];
  state.document = createDocumentEnvelope({ documentId: "compare-search-camera", domainId: "netlist", model: state.design });
  Object.assign(state.compare, { active: true, leftModuleName: "left", rightModuleName: "right",
    focusedRootsSynchronized: false, selectionSynchronized: false, synchronized: false });
  state.compare.fullGraphs = prepareCompareWorkspace({ leftModule: state.design.modules[0], rightModule: state.design.modules[1] }).fullGraphs;
  const sessions = createViewSessionStore(), documents = createDocumentStore(), artifacts = createArtifactStore();
  documents.open(state.document);
  let history, controller, completion, beforeInstall, stageError;
  const bridgeOptions = { state, sessions, getDocumentId: () => state.document.documentId,
    onDispatch: (...args) => history?.noteViewCommandDispatch(...args) };
  const singleViewSession = createSingleViewSessionBridge(bridgeOptions);
  const compareViewSessions = createCompareViewSessionBridge(bridgeOptions);
  for (const side of ["left", "right"]) compareViewSessions.replaceRoots(side, ["cell:shared"], "cell:shared");
  const mount = () => ({ querySelector: () => null, classList: { toggle() {} }, hidden: false });
  const elements = { mount: mount(), leftMount: mount(), rightMount: mount(), compareMount: mount(), comparePanel: {},
    compareOutputSelect: {}, compareLayoutSelect: {}, leftModuleSelect: {}, rightModuleSelect: {},
    coneDepthInput: {}, faninDepthInput: {}, fanoutDepthInput: {}, syncCompareInput: {},
    syncCompareSelectionInput: {}, syncCompareFocusInput: {}, moduleBackButton: {}, moduleForwardButton: {} };
  const execution = createWorkspaceExecution({ jobs: createJobCoordinator({ documents, sessions, artifacts }), artifacts });
  const calls = { logs: [], stages: 0, installs: 0, discards: 0, selected: [] }, mounted = new Map();
  const rect = { width: 553, height: 816 };
  const services = new Proxy({ singleViewSession, compareViewSessions,
    renderGeneration: createRenderGeneration(), getCurrentLayoutProvider: () => getLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID),
    getCompareModule: side => state.design.modules.find(module => module.name === state.compare[`${side}ModuleName`]),
    workspaceExecution: { execute(request) { completion = execution.execute(request); return completion; } },
    bindViewHistoryCallbacks: (options, key) => history.bindViewHistoryCallbacks(options, key),
    renderCompareGraphs: options => controller.renderCompareGraphs(options),
    renderGraphMount: async () => ({}),
    logProcess: (...args) => calls.logs.push(args),
    handleLayoutFailure(error) { assert.fail(`Unexpected layout failure: ${error.message}`); }
  }, { get: (target, key) => key in target ? target[key] : () => {} });
  history = createHistoryController({ state, elements, services });
  controller = createCompareWorkspaceController({ state, elements, services, presentation: {
    isMounted: (target, graph) => mounted.get(target) === graph,
    async stage(sides, isCurrent) {
      calls.stages++; await Promise.resolve();
      if (stageError) throw stageError;
      beforeInstall?.();
      return { install() {
        if (!isCurrent()) { calls.discards++; return false; }
        // This is the real presentation protocol: validate currentness once,
        // then install DOM/camera synchronously before query publication.
        for (const { target, workspace } of sides) {
          const side = target === elements.leftMount ? "left" : "right";
          const session = compareViewSessions.readState(side);
          const next = prepareWorkspaceViewport({ transform: session.viewport, viewportFrame: session.viewportFrame }, workspace, rect);
          compareViewSessions.dispatch(side, { type: "viewport.set", viewport: next.viewport,
            viewportFrame: next.viewportFrame, recordHistory: false });
          mounted.set(target, workspace.graph);
        }
        calls.installs++; return true;
      }, discard() { calls.discards++; } };
    }
  } });
  const idle = async () => { await completion; await new Promise(setImmediate); };
  controller.renderCompareGraphs(); await idle();
  history.commitViewHistory({ label: "Focused baseline" });
  const scope = createWorkbenchSearchScope({ readContext: () => ({ document: state.document, active: state.compare.active,
    modules: { left: state.compare.leftModuleName, right: state.compare.rightModuleName },
    graphs: state.compare.graphs, fullGraphs: state.compare.fullGraphs, outputName: state.compare.outputName,
    syncRoots: state.compare.focusedRootsSynchronized, activeSide: state.compare.activeSide,
    syncSelection: state.compare.selectionSynchronized, syncViewport: state.compare.synchronized }), subscribe: sessions.subscribe });
  const navigation = createCompareSearchNavigation({ scope, readBridge: () => compareViewSessions,
    select(kind, name, _focus, side) {
      calls.selected.push({ kind, name, side });
      compareViewSessions.dispatch(side, { type: "selection.set", objectRef: compareViewSessions.objectRef(side, kind, name) });
    }, clearSelection() {}, updateControls() {}, hideResults() {},
    rebuild: options => controller.renderCompareGraphs(options), commitFocus: () => { state.compare.outputName = null; },
    setStatus() {}, logProcess: (...args) => calls.logs.push(args) });
  const activate = () => history.runViewHistoryTransaction({ label: "Locate search target" }, () => navigation.handle(scope.scopeSearchIndex([
    { moduleName: "left", label: "isolated", kind: "instance", target: { kind: "cell", name: "isolated" } }
  ])[0]));
  return { state, calls, sessions, documents, artifacts, mounted, elements, bridge: compareViewSessions, history, activate, idle,
    setBeforeInstall: value => { beforeInstall = value; }, setStageError: value => { stageError = value; }, rect };
}

test("Compare staged frame/camera commit publishes one matching query/artifact/history and restores Back/Forward", async () => {
  const f = await fixture(), originalCamera = f.bridge.readState("left").viewport;
  f.rect.height -= 40; // Real toolbar/ResizeObserver size change during candidate staging.
  f.activate(); await f.idle();
  assert.notDeepEqual(f.bridge.readState("left").viewport, originalCamera);
  assert.deepEqual(f.state.compare.focusedRootNodeIds, { left: ["cell:shared", "cell:isolated"], right: ["cell:shared"] });
  assert.equal(f.state.compare.graphs.left.nodes.some(node => node.id === "cell:isolated"), true);
  assert.equal(f.artifacts.get("compare:left", "compare-left-workspace").value.graph, f.state.compare.graphs.left);
  assert.equal(f.state.compare.workspaceIdentity, createCompareWorkspaceIdentity(f.state));
  assert.equal(f.state.viewHistory.entries.length, 2);
  assert.deepEqual(f.state.viewHistory.entries[1].compare.focusedRootNodeIds.left, ["cell:shared", "cell:isolated"]);
  assert.deepEqual(f.calls.selected, [{ kind: "cell", name: "isolated", side: "left" }]);
  f.history.navigateViewHistory(-1); await f.idle();
  assert.deepEqual(f.state.compare.focusedRootNodeIds.left, ["cell:shared"]);
  assert.equal(f.state.compare.graphs.left.nodes.some(node => node.id === "cell:isolated"), false);
  assert.equal(f.state.compare.workspaceIdentity, createCompareWorkspaceIdentity(f.state));
  f.history.navigateViewHistory(1); await f.idle();
  assert.deepEqual(f.state.compare.focusedRootNodeIds.left, ["cell:shared", "cell:isolated"]);
  assert.equal(f.state.compare.graphs.left.nodes.some(node => node.id === "cell:isolated"), true);
  const stages = f.calls.stages;
  f.history.restoreViewHistoryEntry(f.state.viewHistory.entries[f.state.viewHistory.index]); await f.idle();
  assert.equal(f.calls.stages, stages, "Matching query/artifact identity reuses the mounted pair");
  assert.equal(f.state.restoringViewHistory, false);
  assert.equal(f.calls.logs.filter(row => row[0] === "error").length, 0);
});

test("Compare candidate camera-only changes remain current; immutable override/policy refs stay stable", async () => {
  const f = await fixture(), previous = f.bridge.readState("left");
  f.setBeforeInstall(() => {
    f.bridge.dispatch("left", { type: "viewport.set", viewport: { x: 70, y: -25, scale: 1.5 }, recordHistory: false });
    const next = f.bridge.readState("left");
    for (const key of ["overrides", "layoutPolicy", "presentationPolicy"]) assert.equal(next[key], previous[key]);
  });
  f.activate(); await f.idle();
  assert.deepEqual(f.state.compare.focusedRootNodeIds.left, ["cell:shared", "cell:isolated"]);
  assert.equal(f.calls.selected.length, 1);
  assert.equal(f.state.viewHistory.entries.length, 2);
});

for (const change of ["selection", "depth", "position-map", "size-map", "layout", "presentation", "document"]) {
  test(`Compare ${change} before candidate installation cancels without mounting, roots, history or error`, async () => {
    const f = await fixture(), previousGraphs = f.state.compare.graphs, installs = f.calls.installs;
    f.setBeforeInstall(() => {
      const commands = {
        selection: { type: "selection.set", objectRef: f.bridge.objectRef("left", "cell", "shared") },
        depth: { type: "view.depths.set", faninDepth: 6, fanoutDepth: 5 },
        "position-map": { type: "overrides.set", overrides: { nodePositions: new Map([["cell:shared", { x: 30, y: 40 }]]) } },
        "size-map": { type: "overrides.set", overrides: { nodeSizes: new Map([["cell:shared", { width: 120, height: 90 }]]) } },
        layout: { type: "layout.policy.set", layoutPolicy: { spacing: { cellSpacing: 16 } } },
        presentation: { type: "presentation.policy.set", presentationPolicy: { gateSymbolMode: "rectangle" } }
      };
      if (change === "document") {
        f.state.document = createDocumentEnvelope({ ...f.state.document, sourceRevision: 2 }); f.documents.open(f.state.document);
      } else f.bridge.dispatch("left", { ...commands[change], recordHistory: false });
    });
    f.activate(); await f.idle();
    assert.equal(f.calls.installs, installs); assert.equal(f.state.compare.graphs, previousGraphs);
    assert.deepEqual(f.state.compare.focusedRootNodeIds.left, ["cell:shared"]);
    assert.equal(f.state.viewHistory.entries.length, 1); assert.equal(f.calls.selected.length, 0);
    assert.equal(f.calls.logs.filter(row => row[0] === "error").length, 0);
  });
}

test("Compare staged search failure preserves the original error once and retains the prior pair/query", async () => {
  const f = await fixture(), previous = f.state.compare.graphs;
  const error = new Error("candidate presentation failed", { cause: new Error("original cause") });
  f.setStageError(error); f.activate(); await f.idle();
  const failures = f.calls.logs.filter(row => row[0] === "error");
  assert.equal(failures.length, 1); assert.equal(failures[0][3].error, error);
  assert.equal(failures[0][3].error.cause.message, "original cause");
  assert.deepEqual([failures[0][3].operation, failures[0][3].code], ["search.compare.navigate", "search.compare.failed"]);
  assert.equal(f.state.compare.graphs, previous); assert.deepEqual(f.state.compare.focusedRootNodeIds.left, ["cell:shared"]);
  assert.equal(f.state.viewHistory.entries.length, 1);
});
