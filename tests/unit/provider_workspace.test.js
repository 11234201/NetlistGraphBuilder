import assert from "node:assert/strict";
import test from "node:test";
import { providerModuleToIr, providerModuleStub } from "../../src/domains/netlist/provider_ir_adapter.js";
import { createProviderModuleCache } from "../../src/domains/netlist/provider_module_cache.js";
import { parseTimingLog } from "../../src/timing/timingParser.js";
import { createTimingMatchReporter } from "../../src/app/timing_match_log.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { registerProviderModuleSource, getProviderModuleSource } from "../../src/domains/netlist/provider_source_registry.js";
import { providerFocusedObjectRef, validateProviderTraceSourceRefs, createProviderSourceLookup } from "../../src/domains/netlist/provider_focused_roots.js";
import { graphNodeToObjectRef, objectRefToNodeId } from "../../src/domains/netlist/graph_object_refs.js";
import { queryProviderWorkspace, currentProviderWorkspaceRevision, buildLiveWorkspace } from "../../src/app/provider_workspace_query.js";
import { createWorkspaceComputeRuntime } from "../../src/domains/netlist/workspace_compute_runtime.js";
import { createModuleWorker } from "../helpers/module_worker.js";
import { readProviderWorkspaceFailure, queryProviderWorkspaceRequest } from "../../src/application/provider_workspace.js";
import { buildModuleFullGraph, buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { buildCompareSideWorkspace } from "../../src/app/compareWorkspace.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { createWorkspaceArtifactCache } from "../../src/app/workspaceArtifactCache.js";
import { createWorkspaceRenderController } from "../../src/app/workspace_render_controller.js";
import { createAppState } from "../../src/app/appState.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { sanitizeLogDetails } from "../../src/foundation/log_details.js";
import { createProviderClient } from "../../src/platform/provider_client.js";
import { createMockDesign, flattenMockHierarchy, traceMockSubgraph } from "../../tools/mock_eda_provider.mjs";

const id = canonicalId => ({ canonicalId, displayName: canonicalId, escaped: false });
function fixture() {
  const dto = { ...id("top"), rootModuleName: "chip_top", designId: "chip", sourceRevision: 1,
    occurrencePath: ["u_left"], parameterBinding: [], ports: [],
    nets: ["a", "n", "y"].map(name => ({ ...id(name), range: { msb: 3, lsb: 0 }, signalSpan: null })),
    cells: ["u0", "u1", "u2"].map(name => ({ ...id(name), type: "BUF", isHinst: false, moduleName: null,
      parameterBinding: [], pins: ["A", "Y"].map(pin => ({ ...id(pin), direction: pin === "A" ? "input" : "output", range: null })) })),
    connections: [], assigns: [], diagnostics: [] };
  dto.cells.push({ ...id("nested"), type: "child", isHinst: true, moduleName: "child", parameterBinding: [], pins: [] });
  const module = providerModuleToIr(dto), fullGraph = buildModuleFullGraph({ module });
  const root = providerModuleToIr({ ...dto, ...id("chip_top"), occurrencePath: [], cells: ["u_left", "u_right"].map(name => ({
    ...id(name), type: "top", isHinst: true, moduleName: "top", parameterBinding: [], pins: [] })) });
  const roi = { ...dto, cells: dto.cells.filter(cell => cell.canonicalId === "u1") };
  const result = () => ({ designId: "chip", sourceRevision: 1, rootModuleName: "chip_top", module: structuredClone(roi), boundaries: [], truncated: false });
  const options = { module, moduleLibrary: [root, module], viewMode: "focused", focusedRootNodeIds: ["cell:u1"],
    faninDepth: 0, fanoutDepth: 1, maximumVisibleNodes: 10,
    occurrenceRootModuleName: "chip_top", occurrencePath: ["u_left"], useFanoutHubs: false,
    artifactIdentity: { documentId: "doc", sourceRevision: 1, sessionId: "single" } };
  return { dto, module, fullGraph, roi, result, options };
}
function source(f, request, extra = {}) {
  return registerProviderModuleSource(f.module, { info: { designId: "chip", sourceRevision: 1 },
    client: { request }, documentId: "doc", ...extra });
}

function workerRuntime(t, messages = []) {
  const entry = new URL("../../src/app/workspace_compute_controller.js", import.meta.url);
  const compute = createWorkspaceComputeRuntime(() => createModuleWorker(entry, messages), { buildLiveWorkspace });
  t.after(() => compute.dispose());
  return compute;
}

test("lazy timing resolves verified ancestor paths in the Worker without loading parent graphs or leaking peer records", async t => {
  const f = fixture(), messages = [], requests = [], compute = workerRuntime(t, messages);
  const root = providerModuleStub(f.module.providerBinding, "chip_top");
  const current = providerModuleStub(f.module.providerBinding, "top");
  const input = { ...f.options, module: current, moduleLibrary: [root, current],
    viewMode: "whole", layoutProvider: getLayoutProvider() };
  const lazy = { cache: createProviderModuleCache(), root: "chip_top", limits: { maxNodes: 500, maxDepth: 64 },
    moduleAt: (root, path) => root === "chip_top" && path.length === 1 && path[0] === "branch" ? "parent" : undefined };
  t.after(source({ module: current }, async (method, params) => {
    requests.push(method);
    const module = { ...f.dto, occurrencePath: params.occurrencePath };
    if (method === "design.traceSubgraph") return { ...f.result(), module };
    assert.equal(method, "design.getModuleGraph");
    assert.equal(params.moduleName, "top");
    return module;
  }, { lazy }));
  const timing = parseTimingLog(["@unit ns", "@module chip_top", "point slack", "branch/u0/u1/A -0.5",
    "branch/u1/u1/A 0.125", "@module parent", "point slack", "u0/u1/Y -0.4", "u1/u1/Y 0.25"].join("\n"));
  const original = JSON.stringify(timing);
  for (const [instance, a, y] of [["u0", -0.5, -0.4], ["u1", 0.125, 0.25], ["u0", -0.5, -0.4]]) {
    const { fullGraph } = await compute.build({ ...input, timing, occurrencePath: ["branch", instance] });
    const node = fullGraph.nodes.find(n => n.id === "cell:u1");
    assert.equal(node.timing.pins.A.slack, a);
    assert.equal(node.timing.pins.Y.slack, y);
    assert.equal(fullGraph.timingSummary.matchedRecordCount, 2);
    assert.equal(fullGraph.timingSummary.diagnostics.excludedReasons["occurrence-path-mismatch"], 2);
  }
  const escaped = parseTimingLog("@module parent\npoint slack\nu\\/v/u1/Y -0.3\nu/v/u1/Y -0.9\n");
  const roi = await compute.build({ ...input, viewMode: "focused", timing: escaped, occurrencePath: ["branch", "u/v"] });
  assert.equal(roi.graph.nodes.find(n => n.id === "cell:u1").timing.pins.Y.slack, -0.3);
  assert.equal(roi.fullGraph.timingSummary.matchedRecordCount, 1);
  const deep = { ...input, timing, occurrencePath: ["other", "p", "u0"] };
  const missing = await compute.build(deep);
  const log = createProcessLog(), reporter = createTimingMatchReporter();
  for (let requestId = 1; requestId <= 2; requestId++)
    reporter((level, phase, message, details) => log.append({ level, phase, message, details }),
      missing.fullGraph, timing, { document: input.artifactIdentity, side: "right", requestId });
  const records = log.toJsonLines().trim().split("\n").map(JSON.parse);
  assert.equal(records.length, 1);
  assert.equal(records[0].level, "info");
  assert.equal(records[0].details.code, "timing.no-applicable-records");
  assert.equal(records[0].details.side, "right");
  assert.equal(records[0].details.occurrencePath, "other/p/u0");
  assert.equal(records[0].details.matchedRecordCount, 0);
  assert.deepEqual(requests, ["design.getModuleGraph", "design.getModuleGraph", "design.traceSubgraph", "design.getModuleGraph"]);
  // Double-clicking down the canvas can bypass the directory entirely.
  // Only a validated parent graph establishes the local report scope.
  const parent = providerModuleStub(f.module.providerBinding, "parent");
  t.after(source({ module: parent }, async (method, params) => {
    assert.equal(method, "design.getModuleGraph");
    assert.equal(params.moduleName, "parent");
    return { ...f.dto, ...id("parent"), occurrencePath: params.occurrencePath };
  }, { lazy }));
  await compute.build({ ...input, module: parent, moduleLibrary: [root, parent], occurrencePath: ["other", "p"] });
  lazy.cache.clear();
  const revisited = await compute.build(deep);
  assert.equal(revisited.fullGraph.nodes.find(n => n.id === "cell:u1").timing.pins.Y.slack, -0.4);
  assert.equal(revisited.fullGraph.timingSummary.matchedRecordCount, 1);
  const neighbor = await compute.build({ ...deep, occurrencePath: ["unvisited", "p", "u0"] });
  assert.equal(neighbor.fullGraph.timingSummary.matchedRecordCount, 0);
  assert.equal(JSON.stringify(timing), original);
  assert.equal(root.cells.length, 0);
});

test("live workspace resolves canonical references in a Worker and resumes there with the validated ROI", async t => {
  const f = fixture(), messages = [], phases = [], requests = [];
  const compute = workerRuntime(t, messages);
  t.after(source(f, async (method, params) => { requests.push([method, params]); return f.result(); }));
  const options = { ...f.options, layoutProvider: getLayoutProvider(), onProgress: p => phases.push(p.phase) };
  assert.equal(compute.supports(options), true);
  const value = await compute.build(options);
  assert.deepEqual(value.sourceGraph.nodes.filter(n => n.kind === "cell").map(n => n.id), ["cell:u1"]);
  assert.equal(value.sourceGraph.view.providerTrace, true);
  assert.equal(value.sourceGraph.view.providerSourceScope.documentId, "doc");
  assert.equal(requests[0][1].roots[0].canonicalId, "u1");
  assert.deepEqual(phases.filter(p => p === "fetching" || p.startsWith("provider.")),
    ["provider.references", "fetching", "provider.projection"]);
  assert.ok(phases.indexOf("layout.wires") > phases.indexOf("fetching"));
  assert.equal(messages.length, 2);
  assert.equal(messages[0].options.providerSource.client, undefined);
  assert.equal(messages[1].sources, undefined);
  const projected = await compute.timing({ graph: value.graph, fullGraph: value.fullGraph, autoGraph: value.autoGraph,
    timingOptions: { current: f.module.providerBinding, moduleLibrary: options.moduleLibrary }, dataset: null,
    onProgress: p => phases.push(p.phase) });
  assert.deepEqual(phases.slice(-2), ["timing", "scene"]);
  assert.equal(projected.graph.nodes[0].x, value.graph.nodes[0].x);
  assert.equal(projected.graph.view.providerTrace, true);
  await assert.rejects(compute.build({ ...options, focusedRootNodeIds: ["cell:missing"] }), error => {
    assert.equal(error.code, "provider.invalid-endpoint");
    assert.equal(readProviderWorkspaceFailure(error).documentId, "doc");
    assert.match(error.stack, /provider_focused_roots/);
    return true;
  });
  assert.equal(requests.length, 1);
});

test("cancelling live work stops both trace fetch and resumed Worker, including when a source lease ends", async t => {
  const f = fixture(), messages = [], compute = workerRuntime(t, messages);
  const options = { ...f.options, layoutProvider: getLayoutProvider() };
  const controller = new AbortController();
  const release = source(f, async (_method, _params, { signal }) => {
    controller.abort();
    assert.equal(signal.aborted, true);
    return f.result();
  });
  await assert.rejects(compute.build({ ...options, signal: controller.signal }), { name: "AbortError" });
  assert.equal(messages.length, 1);
  release();
  const stop = source(f, async () => f.result());
  await assert.rejects(compute.build({ ...options, onProgress: p => {
    if (p.phase === "provider.projection") stop();
  } }), { name: "AbortError" });
  assert.equal(messages.length, 3);
  assert.equal(getProviderModuleSource(f.module), null);
});

test("a replacement workspace aborts a live RPC even while the layout Worker is idle", async t => {
  const f = fixture(), messages = [], compute = workerRuntime(t, messages);
  const options = { ...f.options, layoutProvider: getLayoutProvider() };
  let resolve;
  const started = new Promise(yes => { resolve = yes; });
  t.after(source(f, async (_method, _params, { signal }) => {
    resolve(signal);
    await new Promise(yes => signal.addEventListener("abort", yes, { once: true }));
    return f.result();
  }));
  const first = compute.build(options);
  const signal = await started;
  const second = compute.build({ ...options, viewMode: "whole" });
  assert.equal(signal.aborted, true);
  await assert.rejects(first, { name: "AbortError" });
  assert.ok((await second).graph.nodes.some(node => node.id === "cell:u2"));
  assert.equal(messages.length, 2);
});

test("shared workspace consumes remote ROI and retains full source for Inspector", async () => {
  const f = fixture(), requests = [], before = JSON.stringify(f.module);
  const release = source(f, async (method, params) => { requests.push([method, params]); return f.result(); });
  const result = await buildModuleWorkspace({ ...f.options, preparedFullGraph: f.fullGraph, layoutProvider: getLayoutProvider() });
  assert.equal(result.fullGraph, f.fullGraph);
  assert.ok(result.fullGraph.nodes.some(node => node.id === "cell:u2"));
  assert.deepEqual(result.sourceGraph.nodes.filter(node => node.kind === "cell").map(node => node.id), ["cell:u1"]);
  assert.equal(result.sourceGraph.view.providerTrace, true);
  assert.equal(requests[0][0], "design.traceSubgraph");
  assert.deepEqual(requests[0][1].roots[0], { ...id("u1"), kind: "cell", moduleName: "top", occurrencePath: ["u_left"], signalSpan: null });
  assert.equal(requests[0][1].rootModuleName, "chip_top");
  assert.equal(requests[0][1].revision, 1);
  assert.equal(requests[0][1].faninDepth, 0);
  assert.equal(JSON.stringify(f.module), before);
  release();
});

test("qualified scalar source facts do not strip a real canonical backslash or reinterpret the vector interval", () => {
  const f = fixture();
  const module = { ...f.module, nets: [...f.module.nets,
    { name: "a[3:0]", displayName: "\\a[3:0] ", escaped: true },
    { name: "\\a[3:0]", displayName: "\\\\a[3:0] ", escaped: true }] };
  const graph = { ...f.fullGraph, signalConnections: { ...f.fullGraph.signalConnections,
    signalIds: { a: "a", "a[3:0]": "\\\\a[3:0]", "\\a[3:0]": "\\a[3:0]" } } };
  const scalar = providerFocusedObjectRef(module, graph, { kind: "net", localId: "\\\\a[3:0]" });
  assert.equal(scalar.canonicalId, "a[3:0]"); assert.equal(scalar.signalSpan, null); assert.equal(scalar.escaped, true);
  assert.equal(providerFocusedObjectRef(module, graph, { kind: "net", localId: "\\a[3:0]" }).canonicalId, "\\a[3:0]");
  for (const key of [{ kind: "net", localId: "a[3:0]" }, "net:a[3:0]"]) {
    const vector = providerFocusedObjectRef(module, graph, key);
    assert.equal(vector.canonicalId, "a");
    assert.deepEqual(vector.signalSpan, { signalId: "a", left: 3, right: 0 });
  }
  const declared = providerFocusedObjectRef(module, graph, { kind: "net", canonicalId: "a[3:0]" });
  assert.equal(declared.canonicalId, "a[3:0]"); assert.equal(declared.signalSpan, null);
  assert.deepEqual(providerFocusedObjectRef(module, graph, { kind: "net", localId: "a", signalSpan: { signalId: "a", left: 3, right: 0 } }).signalSpan,
    { signalId: "a", left: 3, right: 0 });
  assert.throws(() => providerFocusedObjectRef(module, graph, { kind: "net", localId: "\\unknown[3:0]" }), { code: "provider.invalid-endpoint" });
});

test("typed roots preserve source net slices, formal pins and escaped scalar names", () => {
  const f = fixture(), scope = { occurrencePath: ["u_left"] };
  assert.deepEqual(providerFocusedObjectRef(f.module, f.fullGraph, '["signal","a",2,1]', scope).signalSpan,
    { signalId: "a", left: 2, right: 1 });
  assert.equal(providerFocusedObjectRef(f.module, f.fullGraph, '["pin","cell:u1","A"]', scope).terminalId, "A");
  assert.throws(() => providerFocusedObjectRef(f.module, f.fullGraph, { kind: "cell", localId: "a" }, scope), /source identity/);
  assert.throws(() => providerFocusedObjectRef(f.module, f.fullGraph, '["pin","cell:u1","missing"]', scope), /source identity/);
  assert.throws(() => providerFocusedObjectRef(f.module, f.fullGraph, '["signal","a",7,0]', scope), /source identity/);
  const dto = structuredClone(f.dto); dto.nets.push({ ...id("sig[3:0]"), escaped: true, range: null, signalSpan: null });
  const module = providerModuleToIr(dto);
  const ref = providerFocusedObjectRef(module, buildModuleFullGraph({ module }), "net:sig[3:0]", scope);
  assert.equal(ref.canonicalId, "sig[3:0]"); assert.equal(ref.signalSpan, null); assert.equal(ref.escaped, true);
});

test("Compare A/B consume the same Provider query boundary with independent occurrence scopes", async () => {
  const f = fixture(), requests = [], statuses = [];
  source(f, async (_, params, request) => {
    requests.push([params, request.context]);
    const result = f.result(); result.module.occurrencePath = params.occurrencePath;
    return result;
  });
  const run = side => buildCompareSideWorkspace({ side, module: f.module, fullGraph: f.fullGraph,
    moduleLibrary: f.options.moduleLibrary, workspaceInput: { viewMode: "focused", focusedRootNodeIds: ["cell:u1"], faninDepth: 0, fanoutDepth: 0 },
    occurrenceContexts: { left: { rootModuleName: "chip_top", occurrencePath: ["u_left"] }, right: { rootModuleName: "chip_top", occurrencePath: ["u_right"] } },
    layoutProvider: getLayoutProvider(), useFanoutHubs: false, artifactIdentity: f.options.artifactIdentity,
    onSideStatus: (...args) => statuses.push(args) });
  const [left, right] = await Promise.all([run("left"), run("right")]);
  assert.equal(left.fullGraph, f.fullGraph); assert.equal(right.fullGraph, f.fullGraph);
  assert.deepEqual(left.sourceGraph.nodes.filter(node => node.kind === "cell").map(node => node.id), ["cell:u1"]);
  assert.deepEqual(requests.map(([params]) => params.occurrencePath), [["u_left"], ["u_right"]]);
  assert.deepEqual(requests.map(([, context]) => context.sessionId), ["compare:left", "compare:right"]);
  assert.equal(statuses.filter(([, status]) => status === "ready").length, 2);
});

test("path query consumes ROI and passes independent root/occurrence and exact bits", async () => {
  const f = fixture(), requests = [];
  source(f, async (_, params) => { requests.push(params); return f.result(); });
  const child = providerModuleToIr({ ...f.dto, ...id("child"), occurrencePath: ["u_left", "nested"] });
  const options = { ...f.options, moduleLibrary: [...f.options.moduleLibrary, child], showPath: { enabled: true, acrossHierarchy: true,
    starts: ['["signal","a",2,1]'], ends: [JSON.stringify(["hierarchy-endpoint", "child", ["u_left", "nested"], "cell", "u1", "A"])] } };
  const result = await queryProviderWorkspace({ module: f.module, fullGraph: f.fullGraph, options });
  assert.equal(requests[0].queryKind, "path"); assert.equal(requests[0].crossHierarchy, true);
  assert.deepEqual(requests[0].starts[0].signalSpan, { signalId: "a", left: 2, right: 1 });
  assert.equal(requests[0].ends[0].kind, "pin"); assert.equal(requests[0].ends[0].moduleName, "child");
  assert.deepEqual(requests[0].ends[0].occurrencePath, ["u_left", "nested"]);
  assert.deepEqual(result.visibleGraph.nodes.filter(node => node.kind === "cell").map(node => node.id), ["cell:u1"]);
  assert.equal(result.path.status, "partial"); assert.equal(result.path.fromStart("anything").size, 0);
  assert.deepEqual(result.path.reasons, ["provider-reachability-unknown"]);
  assert.equal(result.path.code, "show-path.partial");
  assert.equal(result.path.distancesAvailable, false);
  for (const row of [...result.path.starts, ...result.path.ends]) {
    assert.equal(row.distancesAvailable, false);
    assert.equal(row.reachabilityUnknown, true, "provider ROI cannot prove individual connections");
  }
  assert.equal(result.fullGraph, f.fullGraph);
});

test("a local Provider path reports the actual distances through its returned graph", async t => {
  const dto = { ...createMockDesign(1, 3).get("large"), rootModuleName: "large" };
  const module = providerModuleToIr(dto), fullGraph = buildModuleFullGraph({ module });
  t.after(registerProviderModuleSource(module, { info: { designId: "mock-chip", sourceRevision: 1 },
    client: { request: async (_, params) => traceMockSubgraph(dto, params) }, documentId: "mock-test", capabilities: ["tracePath"] }));
  const { path } = await queryProviderWorkspace({ module, fullGraph, options: { moduleLibrary: [module],
    showPath: { enabled: true, starts: ["input:a"], ends: ["output:y"] } } });
  assert.equal(path.status, "complete"); assert.deepEqual(path.reasons, []);
  assert.equal(path.unknownDistanceCount, 0);
  assert.deepEqual(path.starts[0].toTarget, { min: 3, max: 3 });
  assert.equal(path.ends[0].reachable, true);
  assert.equal(path.ends[0].min, 3); assert.equal(path.ends[0].max, 3);
});

test("the Provider proves one cross-hierarchy pair without inventing levels or hiding incomplete results", async t => {
  const models = createMockDesign(1, 8, { nestedHierarchy: true });
  const flat = flattenMockHierarchy({ ...models.get("top"), rootModuleName: "top" }, models);
  const moduleLibrary = [...models.values()].map(providerModuleToIr), module = moduleLibrary.find(item => item.name === "top");
  const fullGraph = buildModuleFullGraph({ module, moduleLibrary });
  const key = name => JSON.stringify(["hierarchy-endpoint", "top", [], "port", name, null]);
  const through = [JSON.stringify(["hierarchy-endpoint", "top", [], "cell", "u0", "Y"])];
  const showPath = { enabled: true, acrossHierarchy: true, starts: [key("a")], ends: [key("y")], through };
  const request = async (_, params) => traceMockSubgraph(flat.module, params, flat.aliases);
  t.after(registerProviderModuleSource(module, { info: { designId: "mock-chip", sourceRevision: 1 },
    client: { request }, documentId: "mock-test", capabilities: ["tracePath", "traceOrderedPath"] }));
  const query = async (path, maximumVisibleNodes = 30) => (await queryProviderWorkspace({ module, fullGraph, options: {
    moduleLibrary, maximumVisibleNodes, showPath: path, presentationPolicy: { connectionMode: "bus" }
  } })).path;
  for (const checkpoints of [[], through]) {
    const path = await query({ ...showPath, through: checkpoints });
    assert.equal(path.status, "complete");
    assert.deepEqual(path.reasons, []);
    assert.equal(path.distancesAvailable, false);
    assert.equal(path.unknownDistanceCount, 0);
    assert.equal(path.levels.size, 0);
    for (const row of [...path.starts, ...path.ends]) {
      assert.equal(row.reachable, true); assert.equal(row.reachabilityUnknown, false);
      assert.equal(row.distancesAvailable, false);
    }
  }
  const partial = await query(showPath, 1);
  assert.equal(partial.status, "partial"); assert.deepEqual(partial.reasons, ["budget"]);
  assert.equal(partial.code, "show-path.budget-truncated");
  assert.equal(partial.starts[0].reachabilityUnknown, true);
  const reverse = await query({ ...showPath, starts: showPath.ends, ends: showPath.starts, through: [] });
  assert.equal(reverse.status, "no-path"); assert.equal(reverse.nodeIds.size, 0);
  assert.equal(reverse.starts[0].reachable, false); assert.equal(reverse.starts[0].reachabilityUnknown, false);
  const disconnected = async (_, params) => {
    const trace = structuredClone(await request(_, params));
    trace.module.connections = trace.module.connections.filter(item => item.cellId !== "u0/buf1" || item.pinId !== "Y");
    return trace;
  };
  t.after(registerProviderModuleSource(module, { info: { designId: "mock-chip", sourceRevision: 1 },
    client: { request: disconnected }, documentId: "mock-test", capabilities: ["tracePath"] }));
  const unproven = await query({ ...showPath, through: [] });
  assert.equal(unproven.status, "partial");
  assert.deepEqual(unproven.reasons, ["provider-reachability-unknown"]);
  assert.equal(unproven.starts[0].reachable, false); assert.equal(unproven.starts[0].reachabilityUnknown, true);
});

test("ordered path checkpoints preserve typed order behind immutable negotiated capabilities", async () => {
  const f = fixture(), requests = [], capabilities = ["tracePath", "traceOrderedPath"];
  source(f, async (_, params) => { requests.push(params); return f.result(); }, { capabilities });
  capabilities.push("after-registration");
  assert.deepEqual(getProviderModuleSource(f.module).capabilities, ["tracePath", "traceOrderedPath"]);
  assert.ok(Object.isFrozen(getProviderModuleSource(f.module).capabilities));
  const active = getProviderModuleSource(f.module), invalid = ["tracePath"];
  let getterCalls = 0;
  Object.defineProperty(invalid, "0", { get() { getterCalls++; return "traceOrderedPath"; } });
  for (const capabilities of [new Array(1), invalid]) assert.throws(() => source(f, async () => f.result(), { capabilities }), TypeError);
  assert.equal(getterCalls, 0); assert.equal(getProviderModuleSource(f.module), active); assert.equal(active.signal.aborted, false);
  const showPath = { enabled: true, acrossHierarchy: true, starts: ["cell:u0"], ends: ["cell:u2"],
    through: ['["pin","cell:u1","A"]', '["signal","a",2,1]'] };
  await queryProviderWorkspace({ module: f.module, fullGraph: f.fullGraph, options: { ...f.options, showPath } });
  assert.deepEqual(requests[0].through.map(ref => [ref.kind, ref.canonicalId, ref.terminalId || null]), [["pin", "u1", "A"], ["net", "a", null]]);
  assert.deepEqual(requests[0].through[1].signalSpan, { signalId: "a", left: 2, right: 1 });
  await queryProviderWorkspace({ module: f.module, fullGraph: f.fullGraph, options: { ...f.options, showPath: { ...showPath, through: [] } } });
  assert.equal(Object.hasOwn(requests[1], "through"), false);
  await assert.rejects(queryProviderWorkspace({ module: f.module, fullGraph: f.fullGraph, options: { ...f.options,
    showPath: { ...showPath, through: Array(33).fill("cell:u1") } } }), { code: "provider.invalid-dto" });
  assert.equal(requests.length, 2);
});

test("unsupported ordered path does not fetch or fall back and reports a warning while retaining the canvas", async () => {
  const f = fixture(); let calls = 0;
  source(f, async () => { calls++; return f.result(); }, { capabilities: ["tracePath"] });
  let original;
  try { await queryProviderWorkspace({ module: f.module, fullGraph: f.fullGraph, options: { ...f.options,
    showPath: { enabled: true, starts: ["cell:u0"], ends: ["cell:u2"], through: ["cell:u1"] } } }); }
  catch (error) { original = error; }
  assert.equal(original.code, "provider.unsupported-query"); assert.equal(calls, 0);
  const state = createAppState(DEFAULT_LAYOUT_POLICY), logs = [], graph = { retained: true };
  state.graph = graph;
  const controller = createWorkspaceRenderController({ state, elements: {}, services: { logProcess: (...args) => logs.push(args), setStatus() {} } });
  controller.handleLayoutFailure(original); controller.handleLayoutFailure(original);
  assert.equal(state.graph, graph); assert.equal(logs.length, 1); assert.equal(logs[0][0], "warning");
  assert.equal(logs[0][3].code, "provider.unsupported-query"); assert.equal(logs[0][3].error, original);
  assert.equal(logs[0][3].outcome, "retained-workspace");
});

test("ports-only no-path DTO cannot manufacture a visible path or reachable report", async () => {
  const f = fixture();
  const dto = { ...f.dto, ports: ["a", "y"].map(name => ({ ...id(name), direction: name === "a" ? "input" : "output",
    range: { msb: 3, lsb: 0 }, signalSpan: null })) };
  f.module = providerModuleToIr(dto); f.fullGraph = buildModuleFullGraph({ module: f.module });
  source(f, async () => ({ ...f.result(), module: { ...dto, cells: [], connections: [], assigns: [] } }));
  for (const acrossHierarchy of [false, true]) {
    const key = name => acrossHierarchy ? JSON.stringify(["hierarchy-endpoint", "top", ["u_left"], "port", name, null])
      : f.fullGraph.nodes.find(node => (node.ref?.parentName || node.ref?.name) === name).id;
    const result = await queryProviderWorkspace({ module: f.module, fullGraph: f.fullGraph, options: { ...f.options,
      module: f.module, moduleLibrary: [...f.options.moduleLibrary.filter(module => module.name !== f.module.name), f.module], showPath: { enabled: true, acrossHierarchy,
        starts: [key("a")], ends: [key("y")] } } });
    assert.equal(result.path.status, "no-path"); assert.equal(result.path.nodeIds.size, 0);
    assert.equal(result.visibleGraph.nodes.length, 0); assert.ok(result.path.starts.every(row => !row.reachable));
  }
});

test("cross-hierarchy ROI preserves two identical source leaf identities without changing derived IDs", async () => {
  const f = fixture();
  const childDto = { ...f.dto, ...id("child"), rootModuleName: "top", occurrencePath: [], cells: [f.dto.cells[1]] };
  const child = providerModuleToIr(childDto);
  const topDto = { ...f.dto, rootModuleName: "top", occurrencePath: [], cells: ["left", "right"].map(name => ({
    ...id(name), type: "child", isHinst: true, moduleName: "child", parameterBinding: [], pins: [] })) };
  f.module = providerModuleToIr(topDto); f.fullGraph = buildModuleFullGraph({ module: f.module, moduleLibrary: [child] });
  const sourceRef = path => ({ ...id("u1"), kind: "cell", moduleName: "child", occurrencePath: [path], signalSpan: null });
  const roi = { ...topDto, cells: ["left", "right"].map(path => ({ ...f.dto.cells[1], ...id(path + "/u1"), sourceRef: sourceRef(path) })) };
  source(f, async () => ({ designId: "chip", sourceRevision: 1, rootModuleName: "top", module: roi, boundaries: [], truncated: false }));
  const before = JSON.stringify([f.module, child]);
  const result = await queryProviderWorkspace({ module: f.module, fullGraph: f.fullGraph, options: { ...f.options,
    moduleLibrary: [f.module, child], occurrenceRootModuleName: "top", occurrencePath: [],
    showPath: { enabled: true, acrossHierarchy: true,
      starts: [JSON.stringify(["hierarchy-endpoint", "child", ["left"], "cell", "u1", null])],
      ends: [JSON.stringify(["hierarchy-endpoint", "child", ["right"], "cell", "u1", null])] } } });
  const leaves = result.visibleGraph.nodes.filter(node => node.kind === "cell");
  assert.deepEqual(leaves.map(node => node.ref.instance), ["left/u1", "right/u1"]);
  assert.equal(new Set(leaves.map(node => node.id)).size, 2);
  for (const [i, path] of ["left", "right"].entries()) {
    const ref = graphNodeToObjectRef(leaves[i], { documentId: "doc", unitId: "top" });
    assert.equal(ref.unitId, "child"); assert.equal(ref.localId, "u1"); assert.deepEqual(ref.occurrencePath, [path]);
    assert.equal(objectRefToNodeId(ref, result.visibleGraph), leaves[i].id);
  }
  assert.equal(objectRefToNodeId({ documentId: "doc", unitId: "top", kind: "cell", localId: "u1", occurrencePath: [] }, result.visibleGraph), null);
  assert.equal(JSON.stringify([f.module, child]), before);
  const invalid = structuredClone(roi); invalid.cells[0].sourceRef.occurrencePath = ["missing"];
  assert.throws(() => validateProviderTraceSourceRefs({ module: invalid }, { module: f.module, moduleLibrary: [child], rootModuleName: "top", crossHierarchy: true }),
    { code: "provider.invalid-source-ref" });
  for (const damage of [cell => { cell.sourceRef.escaped = true; }, cell => { cell.pins[0].direction = "output"; },
    cell => { cell.pins[0].range = { msb: 1, lsb: 0 }; }]) {
    const invalid = structuredClone(roi); damage(invalid.cells[0]);
    assert.throws(() => validateProviderTraceSourceRefs({ module: invalid }, { module: f.module, moduleLibrary: [child], rootModuleName: "top", crossHierarchy: true }),
      { code: "provider.invalid-source-ref" });
  }
  const lookup = createProviderSourceLookup([f.module, child]);
  assert.equal(lookup.object("top", ["left"], "cell", "u1", "A").pin, child.cells[0].pins[0]);
  assert.throws(() => lookup.object("top", ["left"], "pin", "u1", "bad"), { code: "provider.invalid-endpoint" });
  const duplicate = structuredClone(roi); duplicate.cells[1].sourceRef = duplicate.cells[0].sourceRef;
  assert.throws(() => validateProviderTraceSourceRefs({ module: duplicate }, { module: f.module, moduleLibrary: [child], rootModuleName: "top", crossHierarchy: true }),
    { code: "provider.invalid-source-ref" });
  const spanned = structuredClone(roi); spanned.nets[0].sourceRef = { ...id("a"), kind: "net", moduleName: "top", occurrencePath: [],
    signalSpan: { signalId: "a", left: 2, right: 1 } };
  assert.throws(() => validateProviderTraceSourceRefs({ module: spanned }, { module: f.module, moduleLibrary: [child], rootModuleName: "top", crossHierarchy: true }),
    { code: "provider.unsupported-source-span" });
});

test("selection resolves only its own Provider declarations and never caches a partial index", () => {
  let cells = 0, nets = 0;
  const failure = new Error("cannot read net declaration", { cause: new TypeError("missing source") });
  const cell = { instance: "u", pins: [{ pin: "A" }] };
  const module = Object.freeze({
    name: "top",
    get cells() { cells++; return [cell]; },
    get nets() {
      nets++;
      return nets === 1 ? [{ name: "u" }, { get name() { throw failure; } }] : [{ name: "n" }];
    },
    get ports() { assert.fail("unexpected port scan"); }
  });
  const lookup = createProviderSourceLookup([module]);
  const select = (kind, localId, terminalId) => providerFocusedObjectRef(module, null, { kind, localId, terminalId });
  assert.equal(select("cell", "u").canonicalId, "u");
  assert.equal(lookup.object("top", [], "pin", "u", "A").pin, cell.pins[0]);
  assert.deepEqual([cells, nets], [1, 0]);
  assert.throws(() => select("net", "n"), error => error === failure);
  assert.equal(select("net", "n").canonicalId, "n");
  assert.throws(() => lookup.object("top", [], "net", "u"), { code: "provider.invalid-endpoint" });
  assert.throws(() => select("constructor", "u"), { code: "provider.invalid-endpoint" });
  assert.deepEqual([cells, nets], [1, 2]);
});

test("successful trace cache is bounded to eight and never shares cancellation between lanes", async () => {
  const f = fixture(); let calls = 0;
  source(f, async () => { calls++; return f.result(); });
  const query = depth => queryProviderWorkspace({ module: f.module, fullGraph: f.fullGraph, options: { ...f.options, faninDepth: depth } });
  for (let depth = 0; depth < 9; depth++) await query(depth);
  assert.equal(calls, 9); await query(8); assert.equal(calls, 9); await query(0); assert.equal(calls, 10);
  const pending = [], requests = [];
  const release = source(f, (_, params, request) => new Promise(resolve => { pending.push(resolve); requests.push([params, request]); }));
  const a = new AbortController(), b = new AbortController();
  const left = queryProviderWorkspace({ module: f.module, fullGraph: f.fullGraph, options: { ...f.options, signal: a.signal } });
  const right = queryProviderWorkspace({ module: f.module, fullGraph: f.fullGraph, options: { ...f.options, signal: b.signal } });
  a.abort(); pending[0](f.result()); pending[1](f.result());
  await assert.rejects(left, { name: "AbortError" }); await right;
  assert.equal(requests[0][1].signal.aborted, true); assert.equal(requests[1][1].signal.aborted, false);
  assert.notEqual(requests[0][0].requestId, requests[1][0].requestId);
  release(); assert.equal(getProviderModuleSource(f.module), null);
});

test("the eight-entry DTO budget is shared across loaded module sources of one live client", async () => {
  const f = fixture(); let calls = 0, serial = 0;
  const client = { request: async (_, params) => { calls++; return { ...f.result(), rootModuleName: params.rootModuleName,
    module: { ...f.roi, canonicalId: params.moduleName, occurrencePath: [], rootModuleName: params.rootModuleName } }; } };
  const sources = [0, 1].map(() => ({ client, signal: new AbortController().signal }));
  const query = (unit, depth) => queryProviderWorkspaceRequest({ source: sources[unit], context: {}, makeParams: () => ({
    designId: "chip", revision: 1, moduleName: "m" + unit, rootModuleName: "m" + unit, occurrencePath: [], queryKind: "cone",
    crossHierarchy: false, maxNodes: 10, requestId: "budget-" + ++serial, faninDepth: depth, fanoutDepth: 0,
    roots: [{ ...id("u1"), kind: "cell", moduleName: "m" + unit, occurrencePath: [], signalSpan: null }] }), toResult: dto => dto });
  for (let depth = 0; depth < 5; depth++) await query(0, depth);
  for (let depth = 0; depth < 4; depth++) await query(1, depth);
  assert.equal(calls, 9); await query(1, 3); assert.equal(calls, 9);
  await query(0, 0); assert.equal(calls, 10);
});

test("disposing or superseding a source prevents a late result and old disposer cannot remove replacement", async () => {
  const f = fixture(); let settle;
  const old = source(f, () => new Promise(resolve => { settle = resolve; }));
  const pending = queryProviderWorkspace({ module: f.module, fullGraph: f.fullGraph, options: f.options });
  const next = source(f, async () => f.result()); old();
  settle(f.result()); await assert.rejects(pending, { name: "AbortError" });
  assert.ok(getProviderModuleSource(f.module)); await queryProviderWorkspace({ module: f.module, fullGraph: f.fullGraph, options: f.options });
  next();
});

test("path cancellation reaches the real ProviderClient and sends the matching cancel RPC without failure logs", async () => {
  const f = fixture(), frames = [], logs = [];
  let started; const active = new Promise(resolve => { started = resolve; });
  const client = createProviderClient({ logProcess: (...args) => logs.push(args), fetch: async (_, request) => {
    const body = JSON.parse(request.body); frames.push(body);
    if (body.method === "design.cancelRequest") return new Response("{}", { status: 200 });
    started(); return new Promise(() => {});
  } });
  const release = registerProviderModuleSource(f.module, { info: { designId: "chip", sourceRevision: 1 }, client, capabilities: ["traceOrderedPath"] });
  const controller = new AbortController();
  const pending = queryProviderWorkspace({ module: f.module, fullGraph: f.fullGraph, options: { ...f.options, signal: controller.signal,
    showPath: { enabled: true, starts: ["cell:u0"], ends: ["cell:u2"], through: ['["pin","cell:u1","A"]'] } } });
  await active; controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(frames[0].method, "design.traceSubgraph"); assert.equal(frames[0].params.queryKind, "path");
  assert.equal(frames[0].params.through[0].canonicalId, "u1");
  assert.equal(frames[1].method, "design.cancelRequest"); assert.equal(frames[1].params.requestId, frames[0].params.requestId);
  assert.deepEqual(logs, []);
  release(); client.close();
});

test("available revision invalidates full graph artifacts without changing the displayed source binding", () => {
  const f = fixture(); let available = 1;
  source(f, async () => f.result(), { availableRevision: () => available });
  const options = { ...f.options, artifactCache: createWorkspaceArtifactCache() };
  const first = buildModuleFullGraph(options); assert.equal(buildModuleFullGraph(options), first);
  available = 2;
  assert.equal(currentProviderWorkspaceRevision(f.module), 2);
  assert.notEqual(buildModuleFullGraph(options), first);
  assert.equal(f.module.providerBinding.sourceRevision, 1);
});

for (const compare of [false, true]) test("Provider failure retains canvas without ELK fallback; compare=" + compare, async () => {
  const f = fixture(), original = Object.assign(new Error("Original trace failure", { cause: new Error("owner cause") }), { code: "provider.busy" });
  source(f, async () => { throw original; });
  let failure; try { await queryProviderWorkspace({ module: f.module, fullGraph: f.fullGraph, options: f.options }); } catch (error) { failure = error; }
  assert.equal(failure, original); assert.equal(readProviderWorkspaceFailure(failure).documentId, "doc");
  const state = createAppState(DEFAULT_LAYOUT_POLICY), logs = [], rejected = [], canvas = { old: true };
  state.compare.active = compare; state.currentModule = f.module; state.graph = canvas;
  const controller = createWorkspaceRenderController({ state, elements: {}, services: {
    logProcess: (...args) => logs.push(args), setStatus() {}, renderCompareGraphs: () => assert.fail("fallback") } });
  const before = state.layoutProviderId;
  controller.handleLayoutFailure(failure, { onFailed: error => rejected.push(error) });
  controller.handleLayoutFailure(failure, {});
  assert.equal(state.graph, canvas); assert.equal(state.layoutProviderId, before);
  assert.equal(logs.length, 1); assert.equal(logs[0][0], "warning"); assert.equal(logs[0][3].error, original);
  assert.equal(logs[0][3].outcome, "retained-workspace"); assert.deepEqual(rejected, [original]);
  assert.equal(sanitizeLogDetails(logs[0][3]).error.cause.message, "owner cause");
});

test("wrong scope and budget fail before projection and do not warm cache", async () => {
  const f = fixture(); let calls = 0;
  source(f, async () => { calls++; return { ...f.result(), rootModuleName: "another", module: { ...f.roi, rootModuleName: "another" } }; });
  for (let i = 0; i < 2; i++) await assert.rejects(queryProviderWorkspace({ module: f.module, fullGraph: f.fullGraph, options: f.options }),
    { code: "provider.invalid-dto" });
  assert.equal(calls, 2);
  assert.equal(queryProviderWorkspace({ module: f.module, fullGraph: f.fullGraph, options: { ...f.options, viewMode: "whole" } }), null);
});

for (const worker of [false, true]) test("a semantically invalid trace is evicted so the identical query recovers, Worker=" + worker, async t => {
  const f = fixture(); let damaged = true, calls = 0;
  t.after(source(f, async () => { calls++; const dto = f.result(); if (damaged) dto.module.cells[0].pins[0].direction = "output"; return dto; }));
  const compute = worker && workerRuntime(t);
  const query = () => worker ? compute.build({ ...f.options, layoutProvider: getLayoutProvider() })
    .then(({ sourceGraph }) => ({ visibleGraph: sourceGraph })) : queryProviderWorkspace({ module: f.module, fullGraph: f.fullGraph, options: f.options });
  await assert.rejects(query(), { code: "provider.invalid-source-ref" });
  damaged = false;
  const recovered = await query();
  assert.equal(calls, 2); assert.equal(recovered.visibleGraph.nodes.filter(node => node.kind === "cell").length, 1);
  await query(); assert.equal(calls, 2);
});

test("trace cannot change source net/port ranges or authoritative port direction", () => {
  const f = fixture(), dto = { ...f.dto, ports: [{ ...id("a"), direction: "input", range: { msb: 3, lsb: 0 }, signalSpan: null }] };
  const module = providerModuleToIr(dto), options = { module, moduleLibrary: f.options.moduleLibrary, rootModuleName: "chip_top", occurrencePath: ["u_left"] };
  for (const damage of [value => { value.ports[0].direction = "output"; },
    value => { value.ports[0].range.msb = 7; }, value => { value.nets[0].range.lsb = 1; }]) {
    const invalid = structuredClone(dto); damage(invalid);
    assert.throws(() => validateProviderTraceSourceRefs({ module: invalid }, options), { code: "provider.invalid-source-ref" });
  }
});

test("ROI whole-vector port sourceRef cannot silently turn a bit selection into the whole bus", async () => {
  const f = fixture(), dto = { ...f.dto, ports: [{ ...id("a"), direction: "input", range: { msb: 3, lsb: 0 }, signalSpan: null }] };
  f.module = providerModuleToIr(dto); f.fullGraph = buildModuleFullGraph({ module: f.module, connectionMode: "bits" });
  const response = { ...f.result(), module: { ...dto, cells: [dto.cells[1]], ports: [{ ...dto.ports[0], sourceRef: {
    ...id("a"), kind: "port", moduleName: "top", occurrencePath: ["u_left"], signalSpan: null } }] } };
  source(f, async () => response);
  const pending = queryProviderWorkspace({ module: f.module, fullGraph: f.fullGraph, options: { ...f.options,
    moduleLibrary: [...f.options.moduleLibrary.filter(module => module.name !== f.module.name), f.module], presentationPolicy: { connectionMode: "bits" } } });
  await assert.rejects(pending, { code: "provider.unsupported-source-span" });
  delete response.module.ports[0].sourceRef;
  source(f, async () => response);
  const result = await queryProviderWorkspace({ module: f.module, fullGraph: f.fullGraph, options: { ...f.options,
    moduleLibrary: [...f.options.moduleLibrary.filter(module => module.name !== f.module.name), f.module], presentationPolicy: { connectionMode: "bits" } } });
  assert.ok(result.visibleGraph.nodes.some(node => node.ref?.bitIndex !== undefined));
});
