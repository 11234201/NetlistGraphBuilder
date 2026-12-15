import test from "node:test";
import assert from "node:assert/strict";
import { loadProviderDocument } from "../../src/application/provider_document_loader.js";
import { hydrateProviderModule, resolveProviderOccurrence } from "../../src/application/provider_lazy_loader.js";
import { createProviderSearch } from "../../src/application/provider_search.js";
import { createProviderSourceSnapshotQuery } from "../../src/app/provider_source_snapshot.js";
import { createRemoteNetlistContext } from "../../src/app/remote_netlist_context.js";
import { createWorkbenchSearchScope } from "../../src/app/workbench_search_scope.js";
import { createProviderHierarchy } from "../../src/application/provider_hierarchy.js";
import { createProviderModuleCache } from "../../src/domains/netlist/provider_module_cache.js";
import { providerDesignToDocument, providerModuleToIr } from "../../src/domains/netlist/provider_ir_adapter.js";
import { registerProviderModuleSource, getProviderModuleSource, providerProjectionForGraph } from "../../src/domains/netlist/provider_source_registry.js";
import { createWorkspaceComputeRuntime } from "../../src/domains/netlist/workspace_compute_runtime.js";
import { validateDirectTrace } from "../../src/domains/netlist/provider_focused_roots.js";
import { createModuleWorker } from "../helpers/module_worker.js";
import { buildLiveWorkspace } from "../../src/app/provider_workspace_query.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { prepareProviderView } from "../../src/app/prepared_design_input.js";
import { directProviderParams, providerNavigation, providerNavigationModule, resolveProviderNavigation } from "../../src/app/provider_navigation.js";
import { runProviderNavigation } from "../../src/app/remote_provider_navigation.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { createMock1mProvider } from "../../tools/mock_1m_provider.mjs";
import { normalizeProviderParams, normalizeProviderResult, normalizeProviderEvent, ProviderDtoError } from "../../src/contracts/data_provider.js";
import { createProviderClient, wasProviderRequestReported } from "../../src/platform/provider_client.js";
import { createSearchControls } from "../../src/ui/searchControls.js";
import { createProcessLog } from "../../src/app/processLog.js";

const scope = { designId: "soc-1m", moduleName: "top", revision: 1, rootModuleName: "top", occurrencePath: [] };

async function fixture(t) {
  const mock = createMock1mProvider({ token: "1m-fixture" });
  t.after(() => mock.close());
  const calls = [], messages = [], logs = [];
  const client = { request(method, params) { calls.push({ method, params }); return mock.dispatch(method, params); } };
  const entry = new URL("../../src/app/workspace_compute_controller.js", import.meta.url);
  const runtime = createWorkspaceComputeRuntime(() => createModuleWorker(entry, messages), { buildLiveWorkspace });
  t.after(() => runtime.dispose());
  const result = await loadProviderDocument({ client, toDocument: providerDesignToDocument });
  const { document, info, capabilities } = result;
  const modules = document.model.modules, module = modules[0];
  const lazy = { cache: createProviderModuleCache(), root: "top", limits: capabilities.limits,
    logProcess(...args) { logs.push(args); } };
  for (const item of modules) t.after(registerProviderModuleSource(item,
    { client, documentId: document.documentId, info, capabilities: capabilities.capabilities, lazy }));
  const build = (options = {}) => runtime.build({ module, moduleLibrary: modules, layoutProvider: getLayoutProvider(),
    viewMode: "search-first", artifactIdentity: { documentId: document.documentId, sourceRevision: info.sourceRevision, sessionId: "single" },
    ...options });
  return { ...result, build, client, calls, module, messages, logs, source: getProviderModuleSource(module) };
}

test("533 definitions start from the first hierarchy page, without building any module graph", async t => {
  const f = await fixture(t);
  assert.deepEqual(f.calls.map(row => row.method), ["provider.getCapabilities", "design.getInfo", "design.getHierarchy"]);
  assert.equal(f.calls[2].params.depth, 1);
  assert.equal(f.document.model.modules.length, 5);
  assert.ok(f.document.model.modules.every(module => Object.isFrozen(module) && module.hydrated === false));
  const hierarchy = createProviderHierarchy({ ...f, modules: f.document.model.modules });
  t.after(hierarchy.dispose);
  assert.equal(hierarchy.read()[0].children.length, 4);
  assert.equal((await hierarchy.loadChildren("top", [])).status, "cached");
  const directory = await f.build();
  assert.equal(directory.graph.view.mode, "search-first");
  assert.equal(directory.graph.view.submoduleCount, 4);
  assert.equal(directory.graph.view.providerDirectory, true);
  assert.equal(f.calls.length, 3);
  const overview = await f.build({ viewMode: "hierarchy-overview" });
  assert.equal(overview.graph.view.mode, "hierarchy-overview");
  assert.equal(f.calls.at(-1).params.includeLeafCells, false);
  assert.equal(providerProjectionForGraph(overview.fullGraph).cells.length, 4);
  await f.build({ viewMode: "hierarchy-overview" });
  assert.equal(f.calls.length, 4);
  assert.equal(f.module.cells.length, 0);
  const cluster = await f.build({ module: f.document.model.modules[1], viewMode: "hierarchy-overview" });
  assert.equal(cluster.graph.nodes.filter(node => node.kind === "cell").length, 4);
  assert.equal(f.calls.at(-1).params.includeLeafCells, false);
});

test("direct provider cone and path reach the production Worker without a full graph or a reference pass", async t => {
  const f = await fixture(t);
  const navigation = providerNavigation(f.module, { target: "cell:g100", faninDepth: 2, fanoutDepth: 1 });
  const result = await f.build(navigation.providerView);
  assert.deepEqual(result.fullGraph.nodes.filter(n => n.kind === "cell").map(n => n.id), ["cell:g98", "cell:g99", "cell:g100", "cell:g101"]);
  assert.equal(f.calls.at(-1).method, "design.traceSubgraph");
  assert.equal(f.messages.length, 1);
  assert.equal(result.graph.view.providerTrace, true);
  assert.equal(Object.isFrozen(providerProjectionForGraph(result.fullGraph)), true);
  const path = providerNavigation(f.module, { starts: ["g100"], ends: ["g105"], through: ["g103"], acrossHierarchy: false });
  const pathResult = await f.build(path.providerView);
  assert.equal(f.calls.at(-1).params.through[0].canonicalId, "g103");
  assert.equal(pathResult.graph.view.mode, "provider-path");
  assert.equal(pathResult.graph.nodes.filter(node => node.kind === "cell").length, 6);
  assert.equal(f.messages.length, 2);
  assert.equal(f.calls.some(c => c.method === "design.getModuleGraph"), false);
  const wrong = { ...f.calls.at(-1).params, roots: [{ kind: "cell", canonicalId: "other", moduleName: "top", occurrencePath: [] }] };
  assert.throws(() => validateDirectTrace({ cells: [], nets: [], ports: [] }, wrong), { code: "provider.invalid-source-ref" });
});

test("a direct cross-hierarchy path proves its own projected selection without fetching unknown peers", async t => {
  const f = await fixture(t);
  const occurrencePath = ["u_cluster0", "u_tile0", "u_unit0"];
  const endpoint = canonicalId => ({ kind: "cell", moduleName: "unit0", occurrencePath, canonicalId });
  const nav = providerNavigation(f.module, { starts: [endpoint("g12")], ends: [endpoint("g15")], acrossHierarchy: true });
  const { graph, fullGraph } = await f.build(nav.providerView);
  const session = { documentId: f.document.documentId, unitId: "top", sessionId: "single:primary",
    selectedObjectRef: { documentId: f.document.documentId, kind: "cell", unitId: "unit0", occurrencePath, localId: "g12" } };
  const query = createProviderSourceSnapshotQuery({ readModules: () => f.document.model.modules,
    readScope: () => ({ ...session, rootModuleName: "top", occurrencePath: [] }), readDisplayGraph: () => graph });
  assert.ok(query.accepts(session.selectedObjectRef, session));
  assert.equal(query.accepts({ ...session.selectedObjectRef, occurrencePath: ["other"] }, session), false);
  assert.equal(query.snapshot(graph.nodes[0]), null);
  const { providerPort } = createRemoteNetlistContext({ document: f.document, currentModule: f.module,
    graph, fullGraph, compare: { active: false } }, { subscribe() {} });
  assert.equal(providerPort.readSelectionSource(session).canonicalId, "g12");
  assert.deepEqual(providerPort.readSelectionSource(session).occurrencePath, occurrencePath);
  assert.equal(f.calls.length, 4);
});

test("paged server search preserves escaped leaf identities and opens a deep occurrence by direct ROI", async t => {
  const f = await fixture(t);
  const search = createProviderSearch({ source: f.source, rootModuleName: "top", isCurrent: () => true });
  const first = await search("g100");
  assert.equal(first.items.length, 30);
  const next = await search("g100", { cursor: first.nextCursor });
  assert.notEqual(first.items[0].id, next.items[0].id);
  const [hit] = (await search("pipe")).items;
  assert.equal(hit.label, "\\u_pipe[0]/reg#1 ");
  const target = providerNavigation(f.module, { target: hit.providerObjectRef });
  assert.equal(target.moduleName, "unit0");
  assert.deepEqual(target.occurrencePath, ["u_cluster0", "u_tile0", "u_unit0"]);
  const module = providerNavigationModule(f.module, target.moduleName);
  const result = await f.build({ module, ...target.providerView, occurrenceRootModuleName: target.rootModuleName, occurrencePath: target.occurrencePath });
  assert.ok(result.graph.nodes.some(node => node.ref?.instance === hit.target.name));
  assert.equal(f.calls.at(-1).params.roots[0].escaped, true);
  assert.equal(f.calls.some(c => c.method === "design.getModuleGraph"), false);
  assert.deepEqual(f.logs, []);
});

test("direct navigation preserves typed endpoint metadata and rejects stale nested references before an RPC", async t => {
  const f = await fixture(t);
  const search = createProviderSearch({ source: f.source, rootModuleName: "top", isCurrent: () => true });
  const [hit] = (await search("pipe")).items;
  const nav = await resolveProviderNavigation(f.module, { target: hit });
  assert.equal(nav.moduleName, "unit0");
  assert.deepEqual(nav.occurrencePath, hit.providerObjectRef.occurrencePath);
  const { providerView } = providerNavigation(f.module, { starts: ["g12"], ends: [hit], acrossHierarchy: true });
  const params = directProviderParams(scope, providerView, f.source, "test-1");
  assert.equal(params.ends[0].displayName, hit.label);
  assert.equal(params.ends[0].escaped, true);
  const before = f.calls.length;
  const job = { name: "focus replace", args: [{ providerObjectRef: { ...hit.providerObjectRef, designId: "other" } }], opts: {} };
  const providerPort = { readSource: () => f.document, readView: () => scope, readProviderModule: () => f.module };
  await assert.rejects(runProviderNavigation(job, { providerPort }), { code: "STALE_REFERENCE" });
  assert.equal(f.calls.length, before);
});

test("refresh carries only a matching live path into a workerless direct query", async t => {
  const f = await fixture(t);
  const path = providerNavigation(f.module, { starts: ["g10"], ends: ["g15"], through: ["g13"] });
  const view = { moduleName: "top", designId: f.info.designId, viewMode: "whole", providerPath: path.providerView.showPath };
  assert.equal(prepareProviderView(f.document, { ...view, designId: "other" }).providerPath, undefined);
  const query = prepareProviderView(f.document, view);
  const result = await buildModuleWorkspace({ module: f.module, moduleLibrary: f.document.model.modules,
    viewMode: "whole", showPath: query.providerPath, layoutProvider: getLayoutProvider() });
  assert.equal(result.graph.view.mode, "provider-path");
  assert.equal(f.calls.at(-1).method, "design.traceSubgraph");
  assert.equal(f.calls.at(-1).params.through[0].canonicalId, "g13");
  assert.equal(f.calls.length, 4);
});

test("plain shell names resolve a supplied deep occurrence from a single parent page", async t => {
  const f = await fixture(t);
  const occurrence = ["u_cluster0", "u_tile0", "u_unit1"];
  const options = { target: "cell:g100", occurrence, commandRequestId: "nav-18", deferred: true };
  const target = await resolveProviderNavigation(f.module, options);
  assert.equal(target.moduleName, "unit1");
  assert.deepEqual(target.providerView.providerRoots[0].occurrencePath, occurrence);
  assert.deepEqual(f.calls.at(-1).params.parentOccurrencePath, occurrence.slice(0, -1));
  assert.equal(f.calls.length, 4);
  await assert.rejects(resolveProviderNavigation(f.module, { ...options, occurrence: ["unknown"] }), { code: "OBJECT_NOT_FOUND" });
  assert.equal(f.logs.length, 1);
  assert.equal(f.logs[0][3].operation, "workbench.intent");
  assert.equal(f.logs[0][3].commandRequestId, "nav-18");
});

test("inconsistent hierarchy pages cannot be reported as a missing object or accepted after disposal", async t => {
  const f = await fixture(t);
  const page = f.skeleton;
  assert.throws(() => normalizeProviderResult("design.getHierarchy", {
    ...page, nodes: [], truncated: true, nextCursor: "again"
  }), ProviderDtoError);
  const client = { request: async () => page };
  const args = { source: { ...f.source, client }, rootModuleName: "top", occurrencePath: ["u_cluster0", "u_tile0"],
    wasReported: wasProviderRequestReported, context: { commandRequestId: "test-2", deferred: true } };
  await assert.rejects(resolveProviderOccurrence(args), { code: "provider.invalid-dto" });
  const details = f.logs[0][3];
  assert.equal(details.commandRequestId, "test-2");
  assert.equal(details.operation, "workbench.intent");
  assert.equal(details.error.code, "provider.invalid-dto");
  client.request = async () => { f.source.dispose(); return page; };
  await assert.rejects(resolveProviderOccurrence({ ...args, occurrencePath: ["u_cluster0"] }), { name: "AbortError" });
  await assert.rejects(hydrateProviderModule({ source: f.source, scope }), { name: "AbortError" });
  assert.equal(f.logs.length, 1);
});

test("module cache caps retained IR, promotes a hit and separates overview, revision and occurrence", async t => {
  const f = await fixture(t);
  const cache = createProviderModuleCache({ maximumModules: 2 });
  const hydrate = i => hydrateProviderModule({ source: { ...f.source, lazy: { cache } },
    scope: { ...scope, moduleName: "cluster" + i, occurrencePath: ["u_cluster" + i] },
    toModule: dto => providerModuleToIr(dto, { hydrated: true }), includeLeafCells: true });
  const a = await hydrate(0), b = await hydrate(1);
  await assert.rejects(hydrateProviderModule({ source: { ...f.source, info: { ...f.info, sourceRevision: 2 }, lazy: { cache } },
    scope: { ...scope, moduleName: "cluster0", occurrencePath: ["u_cluster0"] }, includeLeafCells: true }), ProviderDtoError);
  assert.equal(a, await hydrate(0));
  await hydrate(2);
  assert.notEqual(b, await hydrate(1));
  assert.equal(cache.stats().modules, 2);
  assert.equal(cache.get({ ...scope, moduleName: "cluster1", occurrencePath: ["u_cluster1"], includeLeafCells: false }), undefined);
  assert.equal(cache.get({ ...scope, moduleName: "cluster1", revision: 2, occurrencePath: ["u_cluster1"], includeLeafCells: true }), undefined);
  assert.equal(cache.get({ ...scope, moduleName: "cluster1", occurrencePath: [], includeLeafCells: true }), undefined);
  const tiny = createProviderModuleCache({ maximumObjects: 1 });
  tiny.set(scope, a);
  assert.equal(tiny.stats().modules, 0);
  assert.throws(() => createProviderModuleCache({ maximumModules: 17 }), RangeError);
});

test("busy, missing deferred objects and hydration budget each preserve an owned failure with safe request context", async () => {
  for (const [symbol, number, operation, code] of [
    ["PROVIDER_BUSY", -32003, "provider.request", "provider.busy"],
    ["OBJECT_NOT_FOUND", -32006, "workbench.intent", "OBJECT_NOT_FOUND"],
    ["BUDGET_EXCEEDED", -32007, "provider.hydrate", "provider.budget-exceeded"]
  ]) {
    const log = createProcessLog(), calls = [];
    const client = createProviderClient({ fetch: (_, options) => Response.json({
      jsonrpc: "2.0", id: JSON.parse(options.body).id, error: { code: number, message: "private-message", data: { code: symbol, retryAfterMs: 42 } }
    }), logProcess(level, phase, message, details) {
      calls.push(details); log.append({ level, phase, message, details }); throw new Error("Broken logger");
    } });
    const error = await hydrateProviderModule({ source: { client, lazy: { cache: createProviderModuleCache() } }, scope, includeLeafCells: true,
      context: { commandRequestId: "nav-7", designId: scope.designId, documentRevision: 1, deferred: true } }).catch(value => value);
    assert.ok(wasProviderRequestReported(error));
    assert.equal(calls.length, 1);
    const [details] = calls;
    assert.equal(details.code, code);
    assert.equal(details.operation, operation);
    assert.equal(details.error, error);
    assert.ok(details.requestId && details.error.stack);
    assert.equal(details.commandRequestId, "nav-7");
    assert.equal(details.designId, scope.designId);
    assert.equal(details.documentRevision, 1);
    assert.equal(details.retryAfterMs, 42);
    assert.doesNotMatch(log.toJsonLines(), /private-message/);
  }
});

test("search capability is independent of lazy hydration and reports a terminal partial result once", async t => {
  const f = await fixture(t);
  const page = { designId: f.info.designId, sourceRevision: 1, items: [], truncated: true, nextCursor: null };
  t.after(registerProviderModuleSource(f.module, { info: f.info, documentId: f.document.documentId, capabilities: ["searchObjects"],
    client: { async request(method, params) {
      assert.equal(method, "design.searchObjects");
      assert.equal(params.rootModuleName, "top");
      return page;
    } } }));
  const scope = createWorkbenchSearchScope({ readContext: () => ({ document: f.document }), logProcess: (...args) => f.logs.push(args) });
  const search = scope.scopeSearchIndex([]).providerSearch;
  assert.deepEqual(await search("private-query"), { items: [], nextCursor: null, truncated: true });
  assert.equal(f.logs.length, 1);
  const [level, , , details] = f.logs[0];
  assert.equal(level, "warning");
  assert.equal(details.code, "provider.search-truncated");
  assert.equal(details.operation, "provider.search");
  assert.equal(details.error.path, "$.result.items");
  assert.doesNotMatch(JSON.stringify(details), /private-query/);
});

test("global Provider search uses the active top and rejects old continuations across identical module names", async t => {
  const f = await fixture(t);
  const info = { ...f.info, topModules: ["top", "other"] };
  const document = { ...f.document, model: { ...f.document.model, provider: info } };
  const calls = [];
  let root = "other", wrong = false;
  t.after(registerProviderModuleSource(f.module, { info, documentId: document.documentId, capabilities: ["searchObjects"],
    client: { async request(_method, params) {
      calls.push(params);
      return { designId: info.designId, sourceRevision: info.sourceRevision, rootModuleName: wrong ? "other" : params.rootModuleName,
        items: [], nextCursor: null, truncated: false };
    } } }));
  const scope = createWorkbenchSearchScope({
    readContext: () => ({ document, singleModuleName: "unit0", singleRootModuleName: root }),
    logProcess(...args) { f.logs.push(args); throw Error("diagnostic sink"); }
  });
  const old = scope.scopeSearchIndex([]).providerSearch;
  await old("gate");
  assert.equal(calls[0].rootModuleName, "other");
  root = "top";
  await assert.rejects(old("gate", { cursor: "old-page" }), { name: "AbortError" });
  assert.equal(calls.length, 1);
  assert.deepEqual(f.logs, []);
  wrong = true;
  const error = await scope.scopeSearchIndex([]).providerSearch("private-query").catch(reason => reason);
  assert.ok(error instanceof ProviderDtoError);
  assert.equal(error.path, "$.result.rootModuleName");
  assert.equal(f.logs.length, 1);
  const details = f.logs[0][3];
  assert.equal(details.operation, "provider.search");
  assert.equal(details.rootModuleName, "top");
  assert.equal(details.error, error);
  assert.ok(details.requestId && details.error.stack);
  assert.doesNotMatch(JSON.stringify(details), /private-query|old-page/);
});

test("a scope lookup or diagnostics callback failure cannot replace the original search error", async () => {
  for (const broken of ["scope", "reported"]) {
    const logs = [], original = new Error("search index unavailable");
    let active = true;
    const source = { signal: new AbortController().signal, documentId: "doc", info: { designId: "chip", sourceRevision: 7 },
      client: { async request() { active = false; throw original; } } };
    const search = createProviderSearch({ source, rootModuleName: "top",
      isCurrent() { if (!active && broken === "scope") throw new Error("scope unavailable"); return true; },
      wasReported() { if (broken === "reported") throw new Error("diagnostic lookup unavailable"); return false; },
      logProcess(...args) { logs.push(args); } });
    await assert.rejects(search("private"), error => error === original);
    assert.equal(logs.length, 1);
    const details = logs[0][3];
    assert.equal(details.error, original);
    assert.equal(details.operation, "provider.search");
    assert.equal(details.documentRevision, 7);
    assert.ok(details.requestId);
    assert.doesNotMatch(JSON.stringify(details), /private/);
  }
});

test("oversized search retains its original DTO error and reports the owning budget operation exactly once", async () => {
  const logs = [];
  const client = createProviderClient({ fetch: () => new Response("private", { headers: { "content-length": 33 * 1024 * 1024 } }),
    logProcess: (...args) => logs.push(args) });
  const source = { client, info: { designId: "chip", sourceRevision: 1 }, signal: new AbortController().signal };
  const search = createProviderSearch({ source, rootModuleName: "top", isCurrent: () => true,
    wasReported: wasProviderRequestReported, logProcess: (...args) => logs.push(args) });
  const error = await search("private-query").catch(value => value);
  assert.ok(error instanceof ProviderDtoError);
  assert.equal(logs.length, 1);
  assert.equal(logs[0][3].error, error);
  assert.equal(logs[0][3].operation, "provider.search");
  assert.equal(logs[0][3].code, "provider.budget-exceeded");
  assert.doesNotMatch(JSON.stringify(logs), /private/);
  client.close();
});

test("state events and search pages reject out-of-budget, ambiguous or non-progressing envelopes", () => {
  const event = { type: "provider.state", eventId: 2, designId: "chip", state: "busy", operation: "opt", retryAfterMs: 2000 };
  assert.deepEqual(normalizeProviderEvent(event), event);
  for (const invalid of [{ state: "other" }, { operation: "x".repeat(129) }, { retryAfterMs: 60001 }, { token: "private" }])
    assert.throws(() => normalizeProviderEvent({ ...event, ...invalid }), ProviderDtoError);
  const params = { designId: "chip", revision: 1, query: "x", limit: 1, cursor: null, requestId: "s1" };
  for (const invalid of [{ query: "" }, { query: "x".repeat(257) }, { limit: 201 }, { kinds: ["pin"] }, { kinds: ["net", "net"] }])
    assert.throws(() => normalizeProviderParams("design.searchObjects", { ...params, ...invalid }), ProviderDtoError);
  assert.throws(() => normalizeProviderResult("design.searchObjects", { designId: "chip", sourceRevision: 1,
    items: [], truncated: true, nextCursor: "again" }), ProviderDtoError);
});

test("server search supersedes pending results, escapes labels and uses the next opaque cursor", async () => {
  const elements = { searchInput: { value: "old" }, searchClearButton: {},
    searchResults: { innerHTML: "", hidden: true, insertAdjacentHTML(_, text) { this.innerHTML += text; } } };
  let visible;
  const pending = [], controls = createSearchControls({ elements, getIndex: () => [], onChange(state) { visible = state.searchResults; },
    search: (_, query, options) => new Promise(resolve => pending.push({ resolve, options })) });
  controls.handleSearchInput();
  elements.searchInput.value = "current";
  controls.handleSearchInput();
  assert.ok(pending[0].options.signal.aborted);
  pending[1].resolve({ items: [{ label: "<unsafe>", kind: "cell", target: { kind: "cell" } }], nextCursor: "next" });
  await Promise.resolve();
  pending[0].resolve({ items: [{ label: "old" }] });
  await Promise.resolve();
  assert.match(elements.searchResults.innerHTML, /&lt;unsafe&gt;/);
  assert.doesNotMatch(elements.searchResults.innerHTML, /<unsafe>|old/);
  visible.show(0, 1);
  assert.equal(visible.at(0).label, "<unsafe>");
  assert.equal(pending[2].options.cursor, "next");
  controls.clearSearch();
  assert.ok(pending[2].options.signal.aborted);
});
