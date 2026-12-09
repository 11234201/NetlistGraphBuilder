import assert from "node:assert/strict";
import test from "node:test";
import { createAppState } from "../../src/app/appState.js";
import { createCompareViewSessionBridge } from "../../src/app/compare_view_session_bridge.js";
import { createCompareWorkspaceController } from "../../src/app/compare_workspace_controller.js";
import { createHistoryController } from "../../src/app/history_controller.js";
import { createPresentationController } from "../../src/app/presentation_controller.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { createSingleViewSessionBridge } from "../../src/app/single_view_session_bridge.js";
import { createWorkspaceRenderController } from "../../src/app/workspace_render_controller.js";
import { createWorkspaceServices } from "../../src/app/workspace_services.js";
import { createDocumentEnvelope } from "../../src/contracts/document.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { createRenderGeneration } from "../../src/render/renderGeneration.js";

const mux = "OP_MUX u (.A(a), .B(b), .SEL(sel), .Y(y));";
const and = "AND2X1 u (.A(a), .B(b), .Y(y));";
const moduleSource = (name, body) => `module ${name}(input a, b, sel, output y); ${body} endmodule`;
const cellConfig = { cells: { OP_MUX: { gateKind: "MUX", pins: { A: "input", B: "input", SEL: "input", Y: "output" } } } };
const noOp = () => {};
const tick = () => new Promise(resolve => setImmediate(resolve));

function svgMount(ownerDocument) {
  return {
    ownerDocument,
    childNodes: [],
    classList: { toggle: noOp },
    set innerHTML(svg) { this.childNodes = [svg]; },
    querySelector: () => null,
    replaceChildren(...children) { this.childNodes = children; }
  };
}

function setup({ compare = false, left = mux, right = and, vector = false } = {}) {
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  state.presentationPolicy.gateSymbolMode = "rectangle";
  state.compare.presentationPolicies.left.gateSymbolMode = "rectangle";
  state.compare.presentationPolicies.right.gateSymbolMode = "rectangle";
  const workspaces = createWorkspaceServices();
  const log = createProcessLog();
  const documentId = "p8-document";
  state.currentSource = `${moduleSource("top", left)}\n${moduleSource("peer", right)}`;
  if (vector) state.currentSource = state.currentSource.replaceAll("input a, b, sel, output y", "input [3:0] a, b, input sel, output [3:0] y");
  state.document = workspaces.documents.open(createDocumentEnvelope({ documentId, domainId: "netlist",
    sourceRevision: 7, model: parseVerilog(state.currentSource) }));
  state.design = state.document.model;
  state.currentModule = state.design.modules[0];
  state.cellConfig = cellConfig;
  state.compare.active = compare;
  state.compare.leftModuleName = "top";
  state.compare.rightModuleName = "peer";
  state.layoutProviderId = "elk-layered";
  const bridgeOptions = { state, sessions: workspaces.viewSessions, getDocumentId: () => state.document.documentId };
  const singleViewSession = createSingleViewSessionBridge(bridgeOptions);
  const compareViewSessions = createCompareViewSessionBridge(bridgeOptions);
  singleViewSession.importNavigation({});

  const actual = getLayoutProvider();
  const layouts = [];
  const provider = {
    id: state.layoutProviderId, label: "Test ELK", executionMode: "async", measurementContract: actual.measurementContract,
    layoutMeasured(graph, options) {
      layouts.push({ moduleName: graph.diagram.moduleName, ...options });
      return this.failure ? this.failure(graph, options) : actual.layoutMeasured(graph, options);
    }
  };
  const replacements = [];
  const ownerDocument = { createElement: () => svgMount(ownerDocument) };
  const elements = new Proxy({ mount: svgMount(ownerDocument), compareMount: svgMount(ownerDocument),
    leftMount: svgMount(ownerDocument), rightMount: svgMount(ownerDocument) },
    { get: (target, key) => target[key] ||= {} });
  for (const key of ["mount", "leftMount", "rightMount"]) {
    const mount = elements[key];
    const install = mount.replaceChildren;
    mount.replaceChildren = function (...children) {
      if (this.failInstallation) { this.failInstallation = false; throw new Error("cannot install candidate scene", { cause: new Error(key) }); }
      replacements.push(key);
      install.apply(this, children);
    };
  }
  const services = new Proxy({ ...workspaces, singleViewSession, compareViewSessions, renderGeneration: createRenderGeneration(),
    getCurrentLayoutProvider: () => provider,
    logProcess: (level, phase, message, details) => log.append({ level, phase, message, details })
  }, { get: (target, key) => target[key] || noOp });
  const context = { state, elements, services };
  Object.assign(services, createWorkspaceRenderController(context));
  Object.assign(services, createCompareWorkspaceController(context));
  const history = createHistoryController(context);
  Object.assign(services, history);
  const presentation = createPresentationController(context);
  const select = (mode, setting) => history.runViewHistoryTransaction({ label: "Change schematic presentation" }, () => presentation.commitGateSymbolMode(mode, setting));
  return {
    state, elements, layouts, provider, replacements, select, history, log, workspaces,
    async open() {
      await new Promise((resolve, reject) => {
        const options = { onRendered: resolve, onCommitted: resolve, onFailed: reject, onCancelled: () => reject(new Error("initial render cancelled")) };
        if (compare) services.renderCompareGraphs(options);
        else services.renderCurrentModuleGraph(options);
      });
      history.recordViewHistory();
    }
  };
}

function selectSide(graph) {
  return graph.nodes.find(node => node.id === "cell:u")?.ports.find(port => port.pin === "SEL")?.side;
}

for (const compare of [false, true]) test(`failed connection projection retains the ${compare ? "Compare" : "Single"} workspace and policy`, async () => {
  const env = setup({ compare });
  await env.open();
  const before = compare ? env.state.compare.graphs : env.state.graph;
  const identity = compare ? env.state.compare.workspaceIdentity : env.state.singleWorkspaceIdentity;
  const error = new Error("connection projection failed", { cause: new Error("original routing error") });
  env.provider.failure = () => Promise.reject(error);
  env.select("bits", "connectionMode");
  await eventually(() => env.log.entries({ level: "error" }).length > 0);
  assert.equal(compare ? env.state.compare.graphs : env.state.graph, before);
  assert.equal(compare ? env.state.compare.workspaceIdentity : env.state.singleWorkspaceIdentity, identity);
  assert.equal(env.state.presentationPolicy.connectionMode, "bus");
  if (compare) for (const side of ["left", "right"]) assert.equal(env.state.compare.presentationPolicies[side].connectionMode, "bus");
  assert.equal(env.elements.netlistConnectionModeSelect.value, "bus");
  assert.equal(env.state.viewHistory.entries.length, 1);
  const [entry] = env.log.entries({ level: "error" });
  assert.equal(entry.details.setting, "connectionMode");
  assert.equal(entry.details.connectionMode, "bits");
  assert.equal(entry.details.outcome, "retained-workspace");
  assert.equal(entry.details.error.stack, error.stack);
  assert.equal(entry.details.error.cause.message, "original routing error");
  assert.equal(entry.details.operation, "layout.provider");
  assert.equal(entry.details.code, "layout.provider-failed");
  assert.equal(entry.details.view, compare ? "compare" : "single");
  assert.deepEqual(JSON.parse(env.log.toJsonLines({ level: "error" })), entry);
});

for (const compare of [false, true]) test(`connection projection and history commit only after routing; compare=${compare}`, async () => {
  const env = setup({ compare, vector: true, left: "assign y=a;", right: "assign y=a;" });
  await env.open();
  const graph = () => compare ? env.state.compare.graphs.left : env.state.graph;
  const mode = () => compare ? env.state.compare.presentationPolicies.left.connectionMode : env.state.presentationPolicy.connectionMode;
  const inputs = () => graph().nodes.filter(node => node.kind === "input").length;
  const originalCount = inputs();
  env.select("bits", "connectionMode");
  assert.equal(mode(), "bus");
  await eventually(() => mode() === "bits" && inputs() > originalCount);
  await eventually(() => compare ? env.state.compare.workspaceIdentity : env.state.singleWorkspaceIdentity);
  assert.equal(env.state.viewHistory.entries.length, 2);
  const bits = graph(), historyIndex = env.state.viewHistory.index;
  env.state.workspaceArtifactCache.clear();
  env.provider.failure = () => Promise.reject(new Error("connection undo failed"));
  env.history.navigateViewHistory(-1);
  assert.equal(mode(), "bits");
  await eventually(() => !env.state.restoringViewHistory);
  assert.equal(mode(), "bits");
  assert.equal(graph(), bits);
  assert.equal(env.state.viewHistory.index, historyIndex);
  assert.equal(env.log.entries({ level: "error" })[0].details.setting, "connectionMode");
  env.provider.failure = null;
  env.history.navigateViewHistory(-1);
  await eventually(() => !env.state.restoringViewHistory);
  assert.equal(mode(), "bus");
  assert.equal(inputs(), originalCount);
  env.history.navigateViewHistory(1);
  await eventually(() => !env.state.restoringViewHistory);
  assert.equal(mode(), "bits");
  assert.ok(inputs() > originalCount);
});

test("switching another presentation setting cancels pending projection and restores both controls", async () => {
  const env = setup();
  await env.open();
  let reject;
  env.provider.failure = () => new Promise((_, no) => { reject = no; });
  env.select("bits", "connectionMode");
  await eventually(() => reject);
  env.select("rectangle");
  assert.equal(env.elements.netlistConnectionModeSelect.value, "bus");
  assert.equal(env.elements.gateSymbolModeSelect.value, "rectangle");
  assert.equal(env.layouts.at(-1).signal.aborted, true);
  reject(new Error("late connection failure"));
  await tick();
  assert.equal(env.log.entries({ level: "error" }).length, 0);
  assert.equal(env.state.viewHistory.entries.length, 1);
});

async function eventually(predicate) {
  for (let attempt = 0; attempt < 50 && !predicate(); attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(predicate(), "asynchronous presentation did not settle");
}

test("equal symbol geometry refreshes the mounted Scene without invoking a layout provider", async () => {
  const env = setup({ left: and });
  await env.open();
  const { graph, autoGraph, scene } = env.state;
  env.select("conventional");
  assert.equal(env.state.scene, scene);
  await eventually(() => env.state.presentationPolicy.gateSymbolMode === "conventional");
  assert.equal(env.layouts.length, 1);
  assert.equal(env.state.graph, graph);
  assert.equal(env.state.autoGraph, autoGraph);
  assert.notEqual(env.state.scene, scene);
  assert.deepEqual(env.replacements, ["mount"]);
  assert.equal(env.state.viewHistory.entries.length, 2);
  const artifact = env.workspaces.workspaceArtifacts.get("single:primary", "single-workspace");
  assert.equal(artifact.value.graph, graph);
  assert.equal(artifact.value.scene, env.state.scene);
});

for (const error of [new Error("invalid scene geometry"), null, "invalid scene geometry"]) {
  test(`a scene-only switch reports the original render failure without trying layout (${String(error)})`, async () => {
    const env = setup({ left: and });
    await env.open();
    const { graph, scene } = env.state;
    env.state.graph = { ...graph, get edges() { throw error; } };
    env.select("conventional");
    await eventually(() => env.log.entries({ level: "error" }).length > 0);
    const [entry] = env.log.entries({ level: "error" });
    assert.equal(env.layouts.length, 1);
    assert.equal(env.state.scene, scene);
    assert.equal(env.state.presentationPolicy.gateSymbolMode, "rectangle");
    assert.equal(entry.details.operation, "render.mount");
    assert.equal(entry.details.sessionId, "single:primary");
    if (error instanceof Error) assert.equal(entry.details.error.stack, error.stack);
    else assert.equal(entry.details.error, error);
  });
}

test("Single MUX history restores the selected symbol and routed endpoint together", async () => {
  const env = setup();
  await env.open();
  const original = env.state.graph;
  assert.equal(selectSide(original), "left");
  env.select("conventional");
  assert.equal(env.state.presentationPolicy.gateSymbolMode, "rectangle");
  assert.equal(env.state.graph, original);
  await eventually(() => selectSide(env.state.graph) === "top");
  assert.equal(env.state.presentationPolicy.gateSymbolMode, "conventional");
  assert.equal(env.layouts.length, 2);
  await eventually(() => !env.state.restoringViewHistory && env.state.singleWorkspaceIdentity);
  env.history.navigateViewHistory(-1);
  await eventually(() => !env.state.restoringViewHistory);
  assert.equal(env.elements.gateSymbolModeSelect.value, "rectangle");
  assert.equal(selectSide(env.state.graph), "left");
  env.history.navigateViewHistory(1);
  await eventually(() => !env.state.restoringViewHistory);
  assert.equal(env.elements.gateSymbolModeSelect.value, "conventional");
  assert.equal(selectSide(env.state.graph), "top");
  assert.equal(env.layouts.length, 2, "History may reuse the valid route for each geometry");
});

test("Compare refreshes its unchanged side and installs both results atomically", async () => {
  const env = setup({ compare: true });
  await env.open();
  const { graphs, scenes } = env.state.compare;
  env.select("conventional");
  assert.equal(env.state.compare.graphs, graphs);
  assert.equal(env.state.compare.scenes, scenes);
  await eventually(() => selectSide(env.state.compare.graphs.left) === "top");
  assert.equal(env.layouts.length, 3);
  assert.equal(env.state.compare.graphs.right, graphs.right);
  assert.notEqual(env.state.compare.scenes.right, scenes.right);
  assert.deepEqual(env.replacements, ["leftMount", "rightMount"]);
  assert.equal(env.state.viewHistory.entries.length, 2);
});

test("Compare mount failure retains both previously visible views and exports original error with its side", async () => {
  const env = setup({ compare: true });
  await env.open();
  const leftDom = env.elements.leftMount.childNodes[0];
  const rightDom = env.elements.rightMount.childNodes[0];
  const graphs = env.state.compare.graphs;
  env.elements.rightMount.failInstallation = true;
  env.select("conventional");
  await eventually(() => env.log.entries({ level: "error" }).length > 0);
  assert.equal(env.state.compare.graphs, graphs);
  assert.equal(env.elements.leftMount.childNodes[0], leftDom);
  assert.equal(env.elements.rightMount.childNodes[0], rightDom);
  assert.equal(env.state.presentationPolicy.gateSymbolMode, "rectangle");
  assert.equal(env.elements.gateSymbolModeSelect.value, "rectangle");
  assert.equal(env.state.viewHistory.entries.length, 1);
  const [entry] = env.log.entries({ level: "error" });
  assert.deepEqual(JSON.parse(env.log.toJsonLines({ level: "error" })), entry);
  assert.deepEqual({ operation: entry.details.operation, code: entry.details.code, side: entry.details.side,
    documentRevision: entry.details.documentRevision, sessionId: entry.details.sessionId },
  { operation: "render.mount", code: "render.mount-failed", side: "right", documentRevision: 7, sessionId: "compare:right" });
  assert.equal(entry.details.outcome, "retained-workspace");
  assert.match(entry.details.jobId, /^job:/);
  assert.equal(entry.details.error.cause.message, "rightMount");
});

test("the failed ELK request keeps original diagnostics and the old graph; superseded failure stays quiet", async () => {
  const env = setup();
  await env.open();
  const graph = env.state.graph;
  let reject;
  env.provider.failure = () => new Promise((_, no) => { reject = no; });
  env.select("conventional");
  await eventually(() => reject);
  const error = Object.assign(new Error("worker failed", { cause: new Error("bad route") }), { diagnostic: { code: "route-input" } });
  reject(error);
  await eventually(() => env.log.entries({ level: "error" }).length > 0);
  const [entry] = env.log.entries({ level: "error" });
  assert.equal(entry.details.operation, "layout.provider");
  assert.equal(entry.details.code, "layout.provider-failed");
  assert.equal(entry.details.documentId, "p8-document");
  assert.equal(entry.details.sessionId, "single:primary");
  assert.equal(entry.details.provider, "elk-layered");
  assert.equal(entry.details.error.stack, error.stack);
  assert.equal(entry.details.error.diagnostic.code, "route-input");
  assert.equal(entry.details.error.cause.message, "bad route");
  assert.equal(env.state.graph, graph);
  assert.equal(env.state.presentationPolicy.gateSymbolMode, "rectangle");

  reject = null;
  env.select("conventional");
  await eventually(() => reject);
  env.select("rectangle");
  assert.equal(env.layouts.at(-1).signal.aborted, true);
  reject(new Error("late worker failure"));
  await tick();
  assert.equal(env.log.entries({ level: "error" }).length, 1);
  assert.equal(env.state.graph, graph);
  assert.equal(env.state.viewHistory.entries.length, 1);

  reject = null;
  env.select("conventional");
  await eventually(() => reject);
  env.state.document = env.workspaces.documents.open(createDocumentEnvelope({ ...env.state.document, sourceRevision: 8 }));
  reject(new Error("error from the previous source revision"));
  await eventually(() => env.elements.gateSymbolModeSelect.value === "rectangle");
  assert.equal(env.log.entries({ level: "error" }).length, 1);
  assert.equal(env.state.presentationPolicy.gateSymbolMode, "rectangle");
});

for (const compare of [false, true]) {
  test(`a failed symbol undo preserves the visible policy and history cursor; compare=${compare}`, async () => {
    const env = setup({ compare });
    await env.open();
    env.select("conventional");
    const activeGraph = () => compare ? env.state.compare.graphs.left : env.state.graph;
    await eventually(() => selectSide(activeGraph()) === "top" && (compare ? env.state.compare.workspaceIdentity : env.state.singleWorkspaceIdentity));
    const index = env.state.viewHistory.index;
    env.state.workspaceArtifactCache.clear();
    env.provider.failure = () => Promise.reject(new Error("undo layout failed"));
    env.history.navigateViewHistory(-1);
    assert.equal(env.state.presentationPolicy.gateSymbolMode, "conventional");
    await eventually(() => !env.state.restoringViewHistory);
    assert.equal(env.state.viewHistory.index, index);
    assert.equal(selectSide(activeGraph()), "top");
    assert.equal(env.elements.gateSymbolModeSelect.value, "conventional");
    assert.equal(env.log.entries({ level: "error" }).length, 1);
    env.provider.failure = null;
    env.history.navigateViewHistory(-1);
    await eventually(() => !env.state.restoringViewHistory);
    assert.equal(env.state.viewHistory.index, index - 1);
    assert.equal(selectSide(activeGraph()), "left");
    assert.equal(env.elements.gateSymbolModeSelect.value, "rectangle");
  });
}
