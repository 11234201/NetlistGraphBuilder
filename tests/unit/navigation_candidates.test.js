import assert from "node:assert/strict";
import test from "node:test";
import { createAppState } from "../../src/app/appState.js";
import { createHistoryController } from "../../src/app/history_controller.js";
import { createModuleNavigationController } from "../../src/app/module_navigation_controller.js";
import { createSearchNavigationController } from "../../src/app/search_navigation_controller.js";
import { createWorkbenchActivity } from "../../src/application/workbench_activity.js";
import { createViewHistoryEntry, pushViewHistory } from "../../src/app/viewHistory.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { createTestViewBridges } from "../helpers/view_session_bridges.js";

function harness() {
  const state = createAppState(), requests = [], logs = [], saved = [];
  state.design = parseVerilog(["first", "second", "third"].map(name =>
    `module ${name}(input a, output y); wire n; BUF u(.A(a), .Y(n)); BUF v(.A(n), .Y(y)); endmodule`).join("\n"));
  state.document = { documentId: "nav", domainId: "netlist", model: state.design };
  state.currentModule = state.design.modules[0];
  state.fullGraph = state.graph = { moduleName: "first", nodes: [], edges: [] };
  const bridges = createTestViewBridges(state);
  bridges.singleViewSession.importQuery({ faninDepth: 2 });
  const elements = new Proxy({}, { get: (target, key) => target[key] ||= {} });
  const services = new Proxy({ ...bridges, SEARCH_FIRST_NODE_THRESHOLD: 1,
    moduleHierarchyController: { render() {} },
    renderCurrentModuleGraph: options => requests.push(options),
    renderCompareGraphs: options => requests.push(options),
    logProcess: (...args) => logs.push(args), persistSession: () => saved.push(state.currentModule.name)
  }, { get: (target, key) => target[key] || (() => {}) });
  const h = { state, requests, services, elements, activity: createWorkbenchActivity(), saved, logs };
  Object.assign(services, createModuleNavigationController(h));
  Object.assign(services, createHistoryController(h));
  Object.assign(services, createSearchNavigationController(h));
  return h;
}

test("cross-module search computes the destination and focus before publishing a module, occurrence or saved workspace", async () => {
  const { state, services, requests } = harness();
  const first = state.currentModule, initial = services.singleViewSession.readState(), graph = state.graph;
  const hit = { moduleName: "second", target: { kind: "cell", name: "u" }, label: "u", kind: "cell" };
  services.activateSearchResult(hit);
  const candidate = requests[0].viewCandidate;
  assert.equal(candidate.single.module.name, "second");
  assert.equal(candidate.single.viewMode, "search-first");
  const workspace = await buildModuleWorkspace({ ...candidate.single, moduleLibrary: state.design.modules,
    layoutProvider: getLayoutProvider(), layoutPolicy: state.layoutPolicy });
  assert.equal(workspace.navigationQuery.viewMode, "focused");
  assert.ok(workspace.graph.nodes.some(node => node.id === "cell:u"));
  assert.equal(state.currentModule, first);
  assert.equal(state.graph, graph);
  assert.equal(services.singleViewSession.readState(), initial);
  assert.equal(state.moduleWorkspaces.size, 0);
  candidate.commit(workspace);
  state.fullGraph = workspace.fullGraph;
  services.singleViewSession.refreshNavigation(workspace.graph);
  assert.equal(state.currentModule.name, "second");
  assert.equal(state.viewMode, "focused");
  assert.deepEqual(state.focusedRootNodeIds, ["cell:u"]);
  assert.deepEqual([...state.moduleWorkspaces.keys()], ["first"]);
});

test("changing either an occurrence root or its canonical path clears only the destination Show Path", () => {
  for (const [rootModuleName, occurrencePath, changed] of [
    ["A", ["u/v"], false], ["B", ["u/v"], true], ["A", ["u", "v"], true]
  ]) {
    const { state, services, requests, elements } = harness();
    state.occurrenceContext = { rootModuleName: "A", occurrencePath: ["u/v"] };
    services.singleViewSession.setShowPath({ enabled: true, starts: ["input:a"], ends: ["output:y"] });
    const saved = state.showPath;
    services.selectModule("first", { rootModuleName, occurrencePath });
    const candidate = requests[0].viewCandidate;
    assert.equal(candidate.single.showPath, changed ? null : undefined);
    assert.equal(state.showPath, saved);
    assert.equal(state.occurrenceContext.rootModuleName, "A");
    candidate.commit({});
    assert.deepEqual(state.showPath, changed ? null : saved);
    assert.ok(elements.moduleHierarchySummary.title.includes(rootModuleName + " / " + occurrencePath.join(" / ")));
  }
});

test("Search-first reveal leaves roots and camera intact until the candidate commits", () => {
  const { state, services, requests } = harness();
  const node = { kind: "cell", id: "cell:u", ref: { instance: "u" } };
  state.fullGraph = { ...state.graph, nodes: [node] };
  services.singleViewSession.importQuery({ viewMode: "search-first" });
  const initial = services.singleViewSession.readState();
  services.activateSearchResult({ moduleName: "first", target: { kind: "cell", name: "u" } });
  assert.equal(services.singleViewSession.readState(), initial);
  assert.deepEqual(requests[0].viewCandidate.single.focusedRootNodeIds, ["cell:u"]);
  requests[0].onCancelled();
  assert.equal(services.singleViewSession.readState(), initial);
  assert.deepEqual(state.focusedRootNodeIds, []);
});

test("locating a visible hit also cancels a previous search whose destination is still loading", () => {
  const { activity, services, requests } = harness();
  const pending = activity.begin({ operation: "navigation.module" });
  services.activateSearchResult({ moduleName: "first", target: { kind: "module" }, label: "first" });
  assert.equal(pending.signal.aborted, true);
  assert.deepEqual(requests, []);
});

test("a retained canvas gesture keeps its own history item when the next view becomes ready", () => {
  const { state, services } = harness();
  services.recordViewHistory({ label: "Initial" });
  let request;
  services.runViewHistoryTransaction({ label: "Focus" }, () => {
    request = services.bindViewHistoryCallbacks({ viewCandidate: {
      commit() { services.singleViewSession.importQuery({ faninDepth: 4 }); }
    } });
  });
  const viewport = { x: 7, y: 3, scale: 2 };
  services.runViewHistoryTransaction({ label: "Pan" }, () => {
    services.singleViewSession.dispatch({ type: "viewport.set", viewport });
  });
  request.viewCandidate.commit();
  request.onRendered();
  assert.equal(state.viewHistory.entries.length, 3);
  assert.equal(state.viewHistory.entries[1].label, "Pan");
  assert.deepEqual(state.viewHistory.entries[1].transform, viewport);
  assert.equal(state.viewHistory.entries[2].faninDepth, 4);
});

test("rapid undo supersedes the pending destination without advancing history on abort or failure", () => {
  const { state, requests, services, saved, logs } = harness();
  for (const moduleName of ["third", "second", "first"]) {
    state.viewHistory = pushViewHistory(state.viewHistory, { ...createViewHistoryEntry(state), moduleName });
  }
  const history = state.viewHistory;
  services.navigateViewHistory(-1);
  services.navigateViewHistory(-1);
  assert.deepEqual(requests.map(r => r.viewCandidate.single.module.name), ["second", "third"]);
  assert.equal(state.viewHistory, history);
  assert.equal(requests[0].viewCandidate.isCurrent(), false);
  requests[0].onCancelled();
  assert.equal(requests[1].viewCandidate.isCurrent(), true);
  requests[1].onFailed(new Error("Mount failed"));
  assert.equal(state.viewHistory, history);
  assert.equal(state.currentModule.name, "first");
  assert.deepEqual(saved, []);
  assert.deepEqual(logs, [], "the render boundary owns the failure");
  services.navigateViewHistory(-1);
  requests[2].viewCandidate.commit();
  requests[2].onRendered();
  assert.equal(state.viewHistory.index, 1);
  assert.equal(state.currentModule.name, "second");
  assert.equal(state.restoringViewHistory, false);
  assert.deepEqual(saved, ["second"]);
});

test("a Compare history candidate keeps Single active and both target sessions unopened until commit", () => {
  const { state, requests, services, saved } = harness();
  const entry = { ...createViewHistoryEntry(state), kind: "compare", compare: {
    leftModuleName: "second", rightModuleName: "third", viewModes: { left: "whole", right: "whole" } } };
  const receipts = [];
  services.restoreViewHistoryEntry(entry, undefined, { onFinished: value => receipts.push(value) });
  assert.equal(requests[0].viewCandidate.compare.leftModule.name, "second");
  assert.equal(requests[0].viewCandidate.compare.rightModule.name, "third");
  assert.equal(state.compare.active, false);
  assert.ok(!services.viewSessions.get("compare:left"));
  assert.ok(!services.viewSessions.get("compare:right"));
  requests[0].onCancelled();
  assert.equal(state.compare.active, false);
  assert.equal(state.restoringViewHistory, false);
  assert.deepEqual(receipts, [{ cancelled: true }]);
  assert.deepEqual(saved, []);
});
