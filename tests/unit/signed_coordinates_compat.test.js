import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_LAYOUT_POLICY, normalizeLayoutPolicy, normalizeLegacyNetlistLayoutPolicy } from "../../src/layout/layoutPolicy.js";
import { assertCurrentImport, resolveImportedWorkspacePolicy } from "../../src/app/netlist_workspace_policy.js";
import { createLayoutGolden, getLayoutGoldenState } from "../../src/domains/netlist/layout_golden.js";
import { applyLayoutGoldenState } from "../../src/app/layoutGoldenImport.js";
import { createAppState } from "../../src/app/appState.js";
import { createSessionSnapshot } from "../../src/app/sessionState.js";
import { createInputController } from "../../src/app/input_controller.js";
import { createSingleViewSessionBridge } from "../../src/app/single_view_session_bridge.js";
import { createCompareViewSessionBridge } from "../../src/app/compare_view_session_bridge.js";
import { createDocumentStore } from "../../src/application/document_store.js";
import { createViewSessionStore } from "../../src/application/view_session_store.js";
import { createViewCommandHandlers } from "../../src/application/view_commands.js";
import { decodeSessionSnapshot, encodeSessionSnapshot } from "../../src/persistence/session_codec.js";
import { restoreSessionNavigation } from "../../src/app/session_view_restore.js";
import { createPreferencesController } from "../../src/app/preferences_controller.js";
import { createGoldenController } from "../../src/app/golden_controller.js";
import { createWorkspaceArtifactCache } from "../../src/app/workspaceArtifactCache.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { createSingleWorkspaceIdentity, createCompareWorkspaceIdentity } from "../../src/app/workspace_identity.js";
import { createDomainViewCommands } from "../../src/app/domain_view_commands.js";
import { createProcessLog } from "../../src/app/processLog.js";

test("new padding is explicit zero while missing legacy fields deterministically restore 160", () => {
  assert.equal(DEFAULT_LAYOUT_POLICY.spacing.topPadding, 0);
  assert.equal(normalizeLayoutPolicy().spacing.topPadding, 0);
  for (const policy of [undefined, null, {}, { spacing: {} }, { spacing: { topPadding: NaN } },
    { spacing: { topPadding: Infinity } }, { spacing: { topPadding: "invalid" } }]) {
    assert.equal(normalizeLegacyNetlistLayoutPolicy(policy).spacing.topPadding, 160);
  }
  for (const [value, expected] of [[0, 0], [160, 160], [800, 800], [999, 800], [-1, 0], ["200", 200], [null, 0], ["", 0]]) {
    assert.equal(normalizeLegacyNetlistLayoutPolicy({ spacing: { topPadding: value } }).spacing.topPadding, expected);
  }
});

test("replace only resets padding, append retains policy, archive absence is independent of the current document", () => {
  for (const topPadding of [0, 800]) {
    const policy = Object.freeze({ name: "preferred", spacing: Object.freeze({ topPadding, cellSpacing: 28, cellPinPitch: 44, margin: 64 }) });
    const fresh = resolveImportedWorkspacePolicy(policy);
    assert.deepEqual(fresh, { name: "preferred", spacing: { topPadding: 0, cellSpacing: 28, cellPinPitch: 44, margin: 64 } });
    assert.deepEqual(resolveImportedWorkspacePolicy(policy, { canAppend: true }), policy);
    assert.equal(resolveImportedWorkspacePolicy(policy, { archiveRestore: true }).spacing.topPadding, 160);
    assert.equal(resolveImportedWorkspacePolicy(policy, { archiveRestore: true, storedPolicy: { spacing: { topPadding: 0 } } }).spacing.topPadding, 0);
    assert.equal(policy.spacing.topPadding, topPadding);
  }
});

test("superseded imports reject before changing any workspace policy", () => {
  const controller = new AbortController(); controller.abort();
  assert.throws(() => assertCurrentImport(controller.signal), { name: "AbortError" });
  assert.doesNotThrow(() => assertCurrentImport());
});

const nodes = [{ id: "cell:u", kind: "cell", label: "u", x: -40.5, y: -80.25, width: 100, height: 72 }];

test("Golden v1-v5 legacy policy migration cannot inherit the prior document padding or shift absolute geometry", () => {
  for (let version = 1; version <= 5; version++) {
    for (const layoutPolicy of [undefined, {}, { spacing: {} }, ...[0, 160, 800].map(topPadding => ({ spacing: { topPadding } }))]) {
      const source = { kind: "netlist-layout-golden", version, moduleName: "top", nodes,
        ...(layoutPolicy !== undefined ? { layoutOptions: { layoutPolicy } } : {}) };
      const imported = getLayoutGoldenState(source);
      const expected = normalizeLegacyNetlistLayoutPolicy(layoutPolicy);
      for (const previous of [0, 800]) {
        const state = createAppState(normalizeLayoutPolicy({ spacing: { topPadding: previous } }));
        applyLayoutGoldenState(state, imported);
        assert.deepEqual(state.layoutPolicy, expected);
        assert.deepEqual(state.nodePositions.get("cell:u"), { x: -40.5, y: -80.25 });
      }
    }
  }
});

test("Session and both Golden export modes explicitly write the workspace padding", () => {
  const graph = { moduleName: "top", nodes, edges: [] };
  for (const topPadding of [0, 160, 800]) {
    const layoutPolicy = normalizeLayoutPolicy({ spacing: { topPadding } });
    for (const diagnostics of [false, true]) {
      const file = createLayoutGolden(graph, { diagnostics, layoutOptions: { layoutPolicy } });
      assert.equal(file.layoutOptions.layoutPolicy.spacing.topPadding, topPadding);
      assert.equal(getLayoutGoldenState(file).layoutPolicy.spacing.topPadding, topPadding);
      assert.equal(Object.hasOwn(file, "viewportFrame"), false);
    }
    const state = createAppState(layoutPolicy);
    const snapshot = createSessionSnapshot(state);
    assert.equal(snapshot.layoutPolicy.spacing.topPadding, topPadding);
  }
  assert.equal(createLayoutGolden(graph).layoutOptions.layoutPolicy.spacing.topPadding, 0);
});

test("nonfinite archive JSON padding falls back to 160 without shifting saved absolute overrides", () => {
  const json = `{"kind":"netlist-layout-golden","version":5,"moduleName":"top","nodes":${JSON.stringify(nodes)},"layoutOptions":{"layoutPolicy":{"spacing":{"topPadding":1e999}}}}`;
  const imported = getLayoutGoldenState(json);
  assert.equal(imported.layoutPolicy.spacing.topPadding, 160);
  assert.deepEqual(imported.nodePositions.get("cell:u"), { x: -40.5, y: -80.25 });
});

function importHarness(topPadding) {
  const state = createAppState(normalizeLayoutPolicy({ spacing: { topPadding, cellSpacing: 28 } }));
  const sessions = createViewSessionStore(), logs = [];
  const options = { state, sessions, getDocumentId: () => state.document?.documentId };
  const singleViewSession = createSingleViewSessionBridge(options);
  const compareViewSessions = createCompareViewSessionBridge(options);
  const noop = () => {};
  const services = new Proxy({
    singleViewSession, compareViewSessions, viewSessions: sessions,
    documents: createDocumentStore(), workspaceJobs: { cancelDocument: noop },
    netlistFeature: { buildSearchIndex: () => [] },
    selectModule(name) {
      state.currentModule = state.design.modules.find(module => module.name === name);
      singleViewSession.dispatch({ type: "unit.set", unitId: name });
    },
    renderCurrentModuleGraph(options = {}) { options.viewCandidate?.commit(); options.onRendered?.({ nodes: [], edges: [] }); },
    logProcess(level, phase, message, details) { logs.push({ level, phase, message, details }); }
  }, { get: (target, key) => key in target ? target[key] : noop });
  const elements = Object.fromEntries(["searchInput", "coneDepthInput", "faninDepthInput", "fanoutDepthInput"].map(key => [key, { value: "" }]));
  return { state, elements, services, singleViewSession, compareViewSessions, logs, controller: createInputController({ state, elements, services }) };
}
const source = "module top(input a,output y); BUF u(.A(a),.Z(y)); endmodule";

test("real document import separates archive intent, launch navigation hints and append", async () => {
  for (const previous of [0, 800]) {
    const h = importHarness(previous);
    await h.controller.loadDesign(source, "top.v", { moduleName: "top" });
    assert.equal(h.singleViewSession.readState().layoutPolicy.spacing.topPadding, 0);
    assert.equal(h.state.layoutPolicy.spacing.cellSpacing, 28);
    await h.controller.loadDesign(source, "old.v", {}, { archiveRestore: true });
    assert.equal(h.state.layoutPolicy.spacing.topPadding, 160, "missing archive policy cannot inherit the prior document");
    await h.controller.loadDesign(source, "old.v", { layoutPolicy: { spacing: { topPadding: 800, cellSpacing: 24 } } }, { archiveRestore: true });
    assert.equal(h.state.layoutPolicy.spacing.topPadding, 800);
    await h.controller.loadDesign("module extra(); endmodule", "extra.v", null, { append: true });
    assert.equal(h.state.layoutPolicy.spacing.topPadding, 800);
    await h.controller.loadDesign(source, "fresh.v", { moduleName: "top" });
    assert.equal(h.state.layoutPolicy.spacing.topPadding, 0);
    assert.equal(h.state.layoutPolicy.spacing.cellSpacing, 24);
  }
});

test("real Compare merge retains legacy padding while the source revision invalidates artifact identity", async () => {
  for (const topPadding of [0, 160, 800]) {
    const h = importHarness(0);
    await h.controller.loadDesign(`${source} module peer(); endmodule`, "before.v",
      { layoutPolicy: { spacing: { topPadding, cellSpacing: 24 } } }, { archiveRestore: true });
    Object.assign(h.state.compare, { active: true, leftModuleName: "top", rightModuleName: "peer" });
    h.compareViewSessions.ensure("left"); h.compareViewSessions.ensure("right");
    const singleKey = createSingleWorkspaceIdentity(h.state), compareKey = createCompareWorkspaceIdentity(h.state);
    h.services.renderCompareGraphs = options => options.onCommitted({ left: { nodes: [] }, right: { nodes: [] } });
    await h.controller.loadDesign("module replacement(); endmodule", "after.v", null, { compareSide: "right" });
    assert.equal(h.state.layoutPolicy.spacing.topPadding, topPadding);
    assert.equal(h.singleViewSession.readState().layoutPolicy.spacing.topPadding, topPadding);
    for (const side of ["left", "right"]) assert.equal(h.compareViewSessions.ensure(side).layoutPolicy.spacing.topPadding, topPadding);
    assert.equal(h.state.layoutPolicy.spacing.cellSpacing, 24);
    assert.equal(h.state.compare.rightModuleName, "replacement");
    assert.notEqual(createSingleWorkspaceIdentity(h.state), singleKey);
    assert.notEqual(createCompareWorkspaceIdentity(h.state), compareKey);
  }
});

test("failed or superseded parsing cannot reset the active document padding or emit cancellation errors", async () => {
  const h = importHarness(800);
  await h.controller.loadDesign(source, "old.v", { layoutPolicy: { spacing: { topPadding: 800 } } }, { archiveRestore: true });
  const originalDocument = h.state.document, originalPolicy = h.state.layoutPolicy;
  assert.throws(() => h.controller.loadDesign("invalid", "broken.v"), /No module declarations/);
  assert.equal(h.state.document, originalDocument); assert.equal(h.state.layoutPolicy, originalPolicy);
  const error = h.logs.find(row => row.details?.code === "netlist.parse-failed");
  assert.equal(error.details.operation, "import.netlist"); assert.ok(error.details.error.stack);
  assert.throws(() => h.controller.loadDesign(source, "missing.v", { moduleName: "missing" }), /Startup module not found/);
  assert.equal(h.state.document, originalDocument); assert.equal(h.state.layoutPolicy, originalPolicy);
  assert.ok(h.logs.find(row => row.details?.code === "netlist.load-failed").details.error.stack);
  h.logs.length = 0;
  for (const beforeParsing of [true, false]) {
    const controller = new AbortController();
    if (beforeParsing) controller.abort();
    assert.throws(() => h.controller.loadDesign(source, "cancelled.v", null, {
      signal: controller.signal, onDesignParsed: () => controller.abort()
    }), { name: "AbortError" });
    assert.equal(h.state.document, originalDocument); assert.equal(h.state.layoutPolicy, originalPolicy);
  }
  assert.equal(h.logs.filter(row => row.level === "error").length, 0);
});

for (const name of ["loadDesign", "loadQuickInputText"]) test(`${name} retains the active AIG and background Netlist policy on post-parse cancellation or failure`, async () => {
  const h = importHarness(800);
  await h.controller.loadDesign(source, "old.v", { layoutPolicy: { spacing: { topPadding: 800, cellSpacing: 24 } } }, { archiveRestore: true });
  const oldDocument = h.state.document, oldPolicy = h.state.layoutPolicy, oldSource = h.state.currentSource;
  const aig = { document: { documentId: "previous-aig" } };
  let workspace = aig, leaves = 0;
  const router = createDomainViewCommands({ readWorkspace: () => workspace, leave() { leaves++; workspace = null; } });
  const log = createProcessLog(), originalLog = h.services.logProcess;
  h.services.logProcess = (level, phase, message, details) => {
    originalLog(level, phase, message, details); log.append({ level, phase, message, details });
  };
  h.logs.length = 0;
  const invoke = options => router.routeCommand(name, (...args) => h.controller[name](...args), name === "loadDesign"
    ? [source, "fresh.v", { moduleName: "top" }, options]
    : [source, { kind: "netlist", label: "fresh.v", ...options }]);
  const retained = () => {
    assert.equal(workspace, aig); assert.equal(leaves, 0); assert.equal(h.state.document, oldDocument);
    assert.equal(h.state.layoutPolicy, oldPolicy); assert.equal(h.state.currentSource, oldSource);
  };
  const cancelled = new AbortController();
  const cancelOptions = { onDesignParsed: () => cancelled.abort(),
    ...(name === "loadDesign" ? { signal: cancelled.signal } : { request: { signal: cancelled.signal } }) };
  await assert.rejects(async () => invoke(cancelOptions), { name: "AbortError" });
  retained(); assert.equal(log.entries({ level: "error" }).length, 0);
  const failure = new Error("post-parse callback failed", { cause: new Error("original callback cause") });
  await assert.rejects(async () => invoke({ onDesignParsed() { throw failure; } }), error => error === failure);
  retained();
  const errors = h.logs.filter(row => row.level === "error");
  assert.equal(errors.length, 1); assert.equal(errors[0].details.error, failure);
  assert.equal(errors[0].details.operation, "import.netlist"); assert.equal(errors[0].details.code, "netlist.load-failed");
  const entry = log.entries({ level: "error" })[0];
  assert.equal(entry.details.error.stack, failure.stack); assert.equal(entry.details.error.cause.message, failure.cause.message);
  const exported = log.toJsonLines().split("\n").filter(Boolean).map(row => JSON.parse(row));
  assert.deepEqual(exported.find(row => row.level === "error").details, entry.details);
  await invoke({});
  assert.equal(workspace, null); assert.equal(leaves, 1); assert.notEqual(h.state.document, oldDocument);
  assert.equal(h.state.layoutPolicy.spacing.topPadding, 0); assert.equal(h.state.layoutPolicy.spacing.cellSpacing, 24);
  assert.equal(log.entries({ level: "error" }).length, 1, "normal import adds no further failure");
});

test("extracted Session navigation preserves the legacy single Focused root fallback", () => {
  let restored;
  restoreSessionNavigation({ viewMode: "focused", coneRootNodeId: "cell:u", faninDepth: 0 }, {
    importNavigation: value => { restored = value; }, importQuery() { assert.fail("legacy root is a valid Focused view"); }
  });
  assert.equal(restored.viewMode, "focused");
  assert.deepEqual(restored.focusedRootNodeIds, ["cell:u"]);
  assert.equal(restored.faninDepth, 0);
});

test("Session preferences import legacy padding at the Netlist owning boundary", () => {
  for (const previous of [0, 800]) for (const stored of [undefined, {}, { spacing: {} },
    ...[0, 160, 800].map(topPadding => ({ spacing: { topPadding } }))]) {
    const h = importHarness(previous);
    Object.assign(h.services, { clamp: (value, min, max) => Math.max(min, Math.min(max, value)),
      setSingleLayoutPolicy: layoutPolicy => h.singleViewSession.importState({ layoutPolicy }),
      layoutSpacingController: { sync() {} }, timingDisplayController: { sync() {} } });
    h.elements.gateSymbolModeSelect = { value: "" };
    createPreferencesController(h).applySessionPreferences({ layoutPolicy: stored });
    assert.equal(h.singleViewSession.readState().layoutPolicy.spacing.topPadding,
      stored?.spacing?.topPadding ?? 160);
    assert.equal(h.logs.filter(row => row.level === "error" || row.level === "warning").length, 0);
  }
});

test("generic ViewSession, AIG policy and archive codecs never apply Netlist padding migration", () => {
  const sessions = createViewSessionStore();
  for (const domainId of ["generic", "aig"]) {
    const layoutPolicy = { deferWholeLayout: true, domainOption: { width: 23 } };
    const sessionId = `${domainId}:policy`;
    sessions.create({ sessionId, documentId: "isolated", domainId, unitId: "whole", layoutPolicy });
    const command = createViewCommandHandlers({ sessions })["layout.policy.set"];
    const updated = command({ sessionId, layoutPolicy: { ...layoutPolicy, spacing: { customSpacing: 7 } } }).session;
    assert.deepEqual(updated.layoutPolicy, { ...layoutPolicy, spacing: { customSpacing: 7 } });
    const archived = decodeSessionSnapshot(encodeSessionSnapshot({ domainId, layoutPolicy }));
    assert.deepEqual(archived.layoutPolicy, layoutPolicy);
    assert.equal(Object.hasOwn(archived.layoutPolicy, "spacing"), false);
  }
  const legacyNetlist = decodeSessionSnapshot(encodeSessionSnapshot({ domainId: "netlist" }));
  assert.equal(Object.hasOwn(legacyNetlist, "layoutPolicy"), false, "generic codec preserves archive absence until Netlist import");
});

test("aborted initialize forwards its request signal and leaves the active workspace intact", async () => {
  const h = importHarness(800), aborted = new AbortController(); aborted.abort();
  h.services.importRequests = { begin: () => ({ signal: aborted.signal, isCurrent: () => true }) };
  await h.controller.initializeApplication({ source, sourceLabel: "old.v" });
  assert.equal(h.state.document, null);
  assert.equal(h.singleViewSession.readState().layoutPolicy.spacing.topPadding, 800);
  assert.equal(h.logs.filter(row => row.level === "error").length, 0);
});

test("padding participates in automatic artifact keys and reuses each retained policy independently", async () => {
  const module = parseVerilog("module tiny(input a); endmodule").modules[0];
  const base = getLayoutProvider(), artifactCache = createWorkspaceArtifactCache();
  let calls = 0;
  const options = { module, moduleLibrary: [module], useFanoutHubs: false, artifactCache,
    artifactIdentity: { documentId: "padding-cache", sourceRevision: 1, sessionId: "single:primary" },
    layoutProvider: { id: base.id, layout(...args) { calls++; return base.layout(...args); } } };
  const graphs = new Map();
  for (const topPadding of [0, 160, 800]) {
    const layoutPolicy = normalizeLayoutPolicy({ spacing: { topPadding } });
    const first = await buildModuleWorkspace({ ...options, layoutPolicy });
    const repeated = await buildModuleWorkspace({ ...options, layoutPolicy: structuredClone(layoutPolicy) });
    assert.equal(repeated.autoGraph, first.autoGraph);
    graphs.set(topPadding, first.autoGraph);
  }
  assert.equal(calls, 3);
  for (const topPadding of [800, 160, 0]) {
    const repeated = await buildModuleWorkspace({ ...options, layoutPolicy: normalizeLayoutPolicy({ spacing: { topPadding } }) });
    assert.equal(repeated.autoGraph, graphs.get(topPadding));
  }
  assert.equal(calls, 3);
});

test("Reset view overrides keeps the workspace's explicit padding", async () => {
  for (const topPadding of [0, 160, 800]) {
    const h = importHarness(topPadding);
    await h.controller.loadDesign(source, "legacy.v", { layoutPolicy: { spacing: { topPadding } } }, { archiveRestore: true });
    h.singleViewSession.importState({ nodePositions: new Map([["cell:u", { x: -40, y: -80 }]]) });
    h.services.setSingleOverrides = overrides => h.singleViewSession.importState({ overrides });
    const policy = h.singleViewSession.readState().layoutPolicy;
    createGoldenController(h).resetLayoutOverridesImpl();
    assert.equal(h.singleViewSession.readState().layoutPolicy, policy);
    assert.equal(h.state.nodePositions.size, 0);
    assert.equal(h.state.layoutPolicy.spacing.topPadding, topPadding);
  }
});
