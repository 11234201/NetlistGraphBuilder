import assert from "node:assert/strict";
import test from "node:test";
import { createAppState } from "../../src/app/appState.js";
import { createCompareWorkspaceController } from "../../src/app/compare_workspace_controller.js";
import { createCompareViewSessionBridge } from "../../src/app/compare_view_session_bridge.js";
import { createSingleViewSessionBridge } from "../../src/app/single_view_session_bridge.js";
import { createBrowserActivity } from "../../src/app/workspace_activity.js";
import { createViewSessionStore } from "../../src/application/view_session_store.js";
import { createDocumentStore } from "../../src/application/document_store.js";
import { createDocumentEnvelope } from "../../src/contracts/document.js";
import { createArtifactStore } from "../../src/application/artifact_store.js";
import { createJobCoordinator } from "../../src/application/job_coordinator.js";
import { createWorkspaceExecution } from "../../src/application/workspace_execution.js";
import { createRenderGeneration } from "../../src/render/renderGeneration.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

function fixture() {
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  state.design = parseVerilog(["one", "two", "three"].map(name =>
    `module ${name}(input a,output y,z); wire n;
      BUF upstream(.A(a),.Y(n)); BUF downstream(.A(n),.Y(y)); INV other(.A(a),.Y(z)); endmodule`).join("\n"));
  state.currentModule = state.design.modules[0];
  const sessions = createViewSessionStore(), documents = createDocumentStore(), artifacts = createArtifactStore();
  state.document = documents.open(createDocumentEnvelope({ documentId: "pair", domainId: "netlist", model: state.design }));
  const bridge = { state, sessions, getDocumentId: () => state.document.documentId };
  const singleViewSession = createSingleViewSessionBridge(bridge);
  singleViewSession.importQuery({ coneDepth: 1 });
  const compareViewSessions = createCompareViewSessionBridge(bridge);
  const workspaceJobs = createJobCoordinator({ documents, sessions, artifacts });
  const logs = [], logProcess = (...args) => logs.push(args);
  const activity = createBrowserActivity(logProcess);
  const element = () => ({ querySelector: () => null, classList: { add() {}, remove() {}, toggle() {} },
    getBoundingClientRect: () => ({ width: 900, height: 640 }), setAttribute() {} });
  const elements = new Proxy({ leftModuleSelect: { value: "one" }, rightModuleSelect: { value: "two" } },
    { get: (target, key) => target[key] ||= element() });
  const services = new Proxy({ singleViewSession, compareViewSessions, workspaceJobs, logProcess,
    renderGeneration: createRenderGeneration(), getCurrentLayoutProvider: () => getLayoutProvider(),
    workspaceExecution: createWorkspaceExecution({ jobs: workspaceJobs, artifacts }),
    bindViewHistoryCallbacks: options => options, runViewHistoryTransaction: (_, run) => run(),
    renderGraphMount: async () => ({ cancelled: false }),
    handleLayoutFailure: error => assert.fail(error.message)
  }, { get: (target, key) => target[key] || (() => {}) });
  const presentation = {
    release() {},
    stage(sides, current, onError) {
      presentation.beforeInstall?.(sides, onError);
      return { install() {
        if (!current()) return false;
        for (const { onViewport } of sides) onViewport?.({ x: 8, y: 2, scale: 1 }, null);
        return true;
      } };
    }
  };
  const controller = createCompareWorkspaceController({ state, elements, services, activity, presentation });
  return { controller, state, activity, presentation, elements, sessions, services, logs };
}

test("Compare pair publishes its modules and cameras only after both sides install", async () => {
  const { controller, state, activity, presentation, sessions, elements, logs, services } = fixture();
  presentation.beforeInstall = sides => {
    assert.equal(sides.length, 2);
    assert.equal(sides[0].viewportRect.width, 450);
    assert.equal(state.compare.active, false);
    assert.ok(!sessions.get("compare:left"));
    activity.cancelChannel();
  };
  await controller.applyCompareSelection();
  assert.equal(state.compare.active, false);
  assert.ok(!sessions.get("compare:left"));
  assert.equal(state.compare.graphs.left, null);
  assert.equal(state.compareWorkspaces.size, 0);
  assert.equal(logs.filter(([level]) => level === "error").length, 0);
  assert.equal(logs.find(row => row[3]?.code === "compare.enter.cancelled")[0], "debug");
  elements.leftModuleSelect.value = "one";
  elements.rightModuleSelect.value = "two";
  presentation.beforeInstall = null;
  await controller.applyCompareSelection();
  assert.equal(state.compare.active, true);
  assert.equal(sessions.require("compare:left").viewport.x, 8);
  assert.equal(sessions.require("compare:right").unitId, "two");
  const previous = state.compare.graphs;
  const cause = new Error("transport");
  const error = new Error("right side failed", { cause });
  presentation.beforeInstall = (_, report) => { report(error, 1); throw error; };
  elements.rightModuleSelect.value = "three";
  await controller.applyCompareSelection();
  assert.equal(state.compare.graphs, previous);
  assert.equal(state.compare.rightModuleName, "two");
  assert.equal(elements.rightModuleSelect.value, "two");
  assert.equal(state.compareWorkspaces.size, 0);
  const failures = logs.filter(row => row[0] === "error");
  assert.equal(failures.length, 1);
  const details = failures[0][3];
  assert.equal(details.error.cause, cause);
  assert.equal(details.code, "render.mount-failed");
  assert.equal(details.side, "right");
  assert.equal(details.rightModule, "three");
  assert.ok(details.jobId && details.activityId);
  let exit;
  services.renderCurrentModuleGraph = options => { exit = options; };
  controller.exitCompareView();
  assert.equal(state.compare.active, true);
  assert.equal(state.compare.graphs, previous);
  exit.viewCandidate.commit();
  assert.equal(state.compare.active, false);
});

test("an output cone remains rooted after normalized Focused state and cancelled depth changes", async () => {
  const { controller, state, presentation, activity, elements } = fixture();
  await controller.applyCompareSelection();
  elements.compareOutputSelect.value = "y";
  await controller.handleCompareOutputChange({ target: elements.compareOutputSelect });
  assert.equal(state.compare.outputName, "y");
  const previous = state.compare.graphs;
  for (const graph of Object.values(previous)) {
    assert.ok(graph.nodes.some(node => node.id === "cell:downstream"));
    assert.ok(!graph.nodes.some(node => node.id === "cell:upstream"));
  }
  const deepen = () => controller.renderCompareGraphs({ viewCandidate: { compare: { coneDepth: 2 }, commit() {} } });
  presentation.beforeInstall = () => activity.cancelChannel();
  await deepen();
  assert.equal(state.compare.graphs, previous);
  presentation.beforeInstall = null;
  await deepen();
  for (const graph of Object.values(state.compare.graphs)) {
    assert.ok(graph.nodes.some(node => node.id === "cell:upstream"));
    assert.ok(!graph.nodes.some(node => node.id === "cell:other"));
  }
});

test("side timing and its badge overrides survive cancelled Compare staging", async () => {
  const { controller, state, presentation, activity } = fixture();
  await controller.applyCompareSelection();
  const original = { instanceCount: 2 };
  controller.setCompareSideTiming("left", original, "before");
  state.compare.timingBadgeChoices.left = { upstream: ["slack"] };
  presentation.beforeInstall = () => activity.cancelChannel();
  await controller.clearCompareSideTiming("left");
  assert.equal(state.compare.sideTiming.left, original);
  assert.equal(state.compare.sideTimingLabels.left, "before");
  assert.deepEqual(state.compare.timingBadgeChoices.left, { upstream: ["slack"] });
  presentation.beforeInstall = null;
  await controller.clearCompareSideTiming("left");
  assert.equal(state.compare.sideTiming.left, null);
  assert.deepEqual(state.compare.timingBadgeChoices.left, {});
});
