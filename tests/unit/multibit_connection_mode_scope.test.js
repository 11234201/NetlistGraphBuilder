import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createAppState, saveCompareWorkspace, restoreCompareWorkspace } from "../../src/app/appState.js";
import { createSingleViewSessionBridge } from "../../src/app/single_view_session_bridge.js";
import { createCompareViewSessionBridge } from "../../src/app/compare_view_session_bridge.js";
import { createViewSessionStore } from "../../src/application/view_session_store.js";
import { createPresentationController } from "../../src/app/presentation_controller.js";
import { createPreferencesController } from "../../src/app/preferences_controller.js";
import { createHistoryController } from "../../src/app/history_controller.js";
import { createSessionSnapshot } from "../../src/app/sessionState.js";
import { createViewHistoryEntry } from "../../src/app/viewHistory.js";
import { encodeSessionSnapshot, decodeSessionSnapshot } from "../../src/persistence/session_codec.js";
import { createCompareWorkspaceIdentity, createSingleWorkspaceIdentity } from "../../src/app/workspace_identity.js";
import { buildCompareWorkspace } from "../../src/app/compareWorkspace.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const source = "module top(input [3:0] a, output [3:0] y); assign y=a; endmodule module peer(input [3:0] a, output [3:0] y); assign y=a; endmodule";
const policy = connectionMode => ({ gateSymbolMode: "rectangle", connectionMode });
const elements = () => new Proxy({}, { get(target, key) { return target[key] ||= {}; } });
function setup(open = true) {
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  if (open) {
    state.document = { documentId: "mode-scope", domainId: "netlist" };
    state.currentSource = source;
    state.design = parseVerilog(source);
    state.currentModule = state.design.modules[0];
    state.compare.leftModuleName = "top"; state.compare.rightModuleName = "peer";
  }
  const sessions = createViewSessionStore(), options = { state, sessions, getDocumentId: () => state.document?.documentId || null };
  const singleViewSession = createSingleViewSessionBridge(options), compareViewSessions = createCompareViewSessionBridge(options);
  if (open) { singleViewSession.importState({ presentationPolicy: policy("bus") }); compareViewSessions.ensure("left"); compareViewSessions.ensure("right"); }
  return { state, sessions, singleViewSession, compareViewSessions };
}
const modes = ({ singleViewSession: single, compareViewSessions: compare }) => [single.readState().presentationPolicy.connectionMode,
  compare.readState("left").presentationPolicy.connectionMode, compare.readState("right").presentationPolicy.connectionMode];
function setCompare(bridges, mode) {
  for (const side of ["left", "right"]) bridges.compareViewSessions.dispatch(side, { type: "presentation.policy.set", presentationPolicy: policy(mode), changesLayout: true });
}

test("Compare connection commands only invalidate its two sessions; shared symbol changes retain each scope", async () => {
  const env = setup(), { state } = env;
  state.compare.active = true;
  let compareRenders = 0, singleRenders = 0, persisted = 0;
  const controller = createPresentationController({ state, elements: elements(), services: {
    ...env, renderCompareGraphs(options) { compareRenders++; options?.presentationCandidate?.commit(); options?.onCommitted(); },
    renderCurrentModuleGraph(options) { singleRenders++; options?.presentationCandidate?.commit(); options?.onRendered(); }, persistSession() { persisted++; }, setStatus() {}
  } });
  const before = env.singleViewSession.readState();
  controller.commitGateSymbolMode("bits", "connectionMode");
  assert.deepEqual(modes(env), ["bus", "bits", "bits"]);
  assert.equal(env.singleViewSession.readState(), before);
  assert.equal(compareRenders, 1); assert.equal(singleRenders, 0); assert.equal(persisted, 1);
  controller.commitGateSymbolMode("bits", "connectionMode");
  assert.equal(compareRenders, 1);
  controller.commitGateSymbolMode("conventional");
  assert.deepEqual(modes(env), ["bus", "bits", "bits"]);
  assert.equal(env.singleViewSession.readState().presentationPolicy.gateSymbolMode, "conventional");
  assert.equal(env.compareViewSessions.readState("right").presentationPolicy.gateSymbolMode, "conventional");
  state.compare.active = false;
  controller.commitGateSymbolMode("bits", "connectionMode");
  controller.commitGateSymbolMode("bus", "connectionMode");
  assert.deepEqual(modes(env), ["bus", "bits", "bits"]);
  assert.equal(singleRenders, 2);
});

test("normal sessions persist Compare modes without Show Path and startup seeds survive document reset", () => {
  const env = setup(); setCompare(env, "bits");
  const saved = decodeSessionSnapshot(encodeSessionSnapshot(createSessionSnapshot(env.state)));
  assert.equal(saved.comparePathView, undefined);
  assert.equal(saved.presentationPolicy.connectionMode, "bus");
  assert.equal(saved.comparePresentationPolicies.left.connectionMode, "bits");
  const fresh = setup(false), controls = elements();
  const preferences = createPreferencesController({ state: fresh.state, elements: controls, services: {
    ...fresh, clamp: value => value, setSingleLayoutPolicy() {}, layoutSpacingController: { sync() {} }, timingDisplayController: { sync() {} }
  } });
  preferences.applySessionPreferences(saved);
  assert.equal(fresh.state.compare.presentationPolicies.right.connectionMode, "bits");
  fresh.compareViewSessions.resetState();
  Object.assign(fresh.state, { document: env.state.document, currentModule: env.state.currentModule });
  fresh.state.compare.leftModuleName = "top"; fresh.state.compare.rightModuleName = "peer";
  assert.deepEqual(modes(fresh), ["bus", "bits", "bits"]);
  fresh.compareViewSessions.resetState();
  assert.deepEqual(modes(fresh), ["bus", "bits", "bits"]);
});

test("Compare history restores side modes without restoring the hidden Single mode", () => {
  const env = setup(), { state } = env;
  state.compare.active = true; setCompare(env, "bits");
  const entry = createViewHistoryEntry(state);
  setCompare(env, "bus");
  env.singleViewSession.dispatch({ type: "presentation.policy.set", presentationPolicy: policy("bits"), changesLayout: true });
  let renders = 0, complete = 0;
  const services = new Proxy({ ...env,
    getCompareModule: side => state.design.modules.find(module => module.name === state.compare[`${side}ModuleName`]),
    renderCompareGraphs(options) { renders++; options.onCommitted(); }
  }, { get(target, key) { return target[key] || (() => {}); } });
  const controller = createHistoryController({ state, elements: elements(), services });
  controller.restoreCompareViewHistoryEntry(entry, () => complete++);
  assert.deepEqual(modes(env), ["bits", "bits", "bits"]);
  assert.equal(entry.presentationPolicy.connectionMode, "bus");
  assert.equal(renders, 1); assert.equal(complete, 1);
});

test("workspace identity and real Compare projection consume side modes independently", async () => {
  const env = setup(), { state } = env;
  const singleKey = createSingleWorkspaceIdentity(state), compareKey = createCompareWorkspaceIdentity(state);
  env.compareViewSessions.importState("right", { presentationPolicy: policy("bits") });
  assert.equal(createSingleWorkspaceIdentity(state), singleKey);
  assert.notEqual(createCompareWorkspaceIdentity(state), compareKey);
  const vectorSource = await readFile(new URL("../fixtures/multibit/04_concat_replicate.v", import.meta.url), "utf8");
  const [leftModule, rightModule] = parseVerilog(`${vectorSource}\n${vectorSource.replace("module top", "module peer")}`).modules;
  const result = await buildCompareWorkspace({ leftModule, rightModule,
    layoutProvider: getLayoutProvider(), useFanoutHubs: false, forceWhole: true,
    presentationPolicy: policy("bus"), presentationPolicies: { left: policy("bus"), right: policy("bits") } });
  assert.equal(result.graphs.left.nodes.filter(node => node.kind === "output").length, 3);
  assert.equal(result.graphs.right.nodes.filter(node => node.kind === "output").length, 41);
  assert.equal(result.graphs.left.validationMetrics.total, 0);
  assert.equal(result.graphs.right.validationMetrics.total, 0);
  assert.deepEqual(modes(env), ["bus", "bus", "bits"]);
});

test("pair snapshots and imported connection changes preserve scope and invalidate old computations", () => {
  const env = setup(), { state } = env;
  const before = env.compareViewSessions.readState("left").computationRevision;
  env.compareViewSessions.importState("left", { presentationPolicy: policy("bits") });
  assert.ok(env.compareViewSessions.readState("left").computationRevision > before);
  saveCompareWorkspace(state);
  setCompare(env, "bus");
  restoreCompareWorkspace(state, "top", "peer", value => env.compareViewSessions.importNavigation(value));
  assert.deepEqual(modes(env), ["bus", "bits", "bus"]);
  env.sessions.close("compare:left");
  assert.equal(env.compareViewSessions.ensure("left").presentationPolicy.connectionMode, "bits");
  const old = decodeSessionSnapshot({ version: 2, presentationPolicy: policy("bits") });
  assert.equal(old.comparePresentationPolicies, undefined);
});
