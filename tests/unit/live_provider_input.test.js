import assert from "node:assert/strict";
import test from "node:test";
import { createLiveProviderInput } from "../../src/app/live_provider_input.js";
import { createImportRequests } from "../../src/application/import_requests.js";
import { createWorkbenchActivity } from "../../src/application/workbench_activity.js";
import { loadProviderDocument, PROVIDER_IMPORT_POLICY } from "../../src/application/provider_document_loader.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { createRemoteNetlistContext } from "../../src/app/remote_netlist_context.js";
import { getProviderModuleSource } from "../../src/domains/netlist/provider_source_registry.js";
import { providerNavigationModule } from "../../src/app/provider_navigation.js";

const identity = canonicalId => ({ canonicalId, displayName: canonicalId, escaped: false });
const graph = { ...identity("top"), designId: "chip", sourceRevision: 7, occurrencePath: [], parameterBinding: [],
  ports: [{ ...identity("a"), direction: "input", range: null, signalSpan: null }],
  nets: [{ ...identity("a"), range: null, signalSpan: null }], cells: [], connections: [], assigns: [], diagnostics: [] };
const info = { designId: "chip", sourceRevision: 7, topModules: ["top"], moduleCount: 1, updatedAt: "2026-12-11T00:00:00Z" };
const capabilities = { protocol: "ngb-provider/1.0", protocolVersion: "1.0", providerName: "Memory EDA", readOnly: true,
  capabilities: ["moduleGraph"], limits: { maxNodes: 50000, maxDepth: 64, maxResponseBytes: 32 * 1024 * 1024 } };

function harness({ query, search = "?provider=1", config, context, activity } = {}) {
  const requests = createImportRequests(activity), installed = [], calls = [], logs = [], status = [];
  const w = { location: { search }, async fetch(url, options) {
    calls.push({ url, options });
    assert.equal(new Headers(options.headers).get("authorization"), "Bearer browser-pair");
    if (url.endsWith("/config")) return config ? config(options) : Response.json({ enabled: true, protocol: "ngb-provider/1.0" });
    const body = JSON.parse(options.body);
    if (query) return query(body, options);
    const result = { "provider.getCapabilities": capabilities, "design.getInfo": info,
      "design.getModuleGraph": graph, "design.cancelRequest": { cancelled: true } }[body.method];
    return Response.json({ jsonrpc: "2.0", id: body.id, result });
  } };
  const input = createLiveProviderInput({ windowTarget: w, token: "browser-pair", importRequests: requests, activity,
    context: context || (() => ({ documentId: "previous", sourceRevision: 3, moduleName: "old", page: "p1" })),
    loadText: async (...args) => { installed.push(args); }, setStatus: value => status.push(value), logProcess: (...args) => logs.push(args) });
  return { input, installed, calls, logs, status, requests };
}

test("provider import reports connection, module fetch and conversion on one cancellable activity", async () => {
  const activity = createWorkbenchActivity({ delayMs: 0 }), phases = [];
  let cancel = false;
  activity.subscribe(({ foreground }) => {
    if (!foreground) return;
    phases.push(foreground);
    if (cancel && foreground.phase === "fetching") activity.cancelChannel();
  });
  const h = harness({ activity });
  await h.input.start();
  assert.deepEqual([...new Set(phases.map(p => p.phase))], ["connecting", "fetching", "preparing"]);
  assert.equal(new Set(phases.map(p => p.activityId)).size, 1);
  assert.ok(phases.some(p => p.total === 1 && p.completed === 0));
  assert.equal(activity.snapshot().foreground, null);
  cancel = true;
  await h.input.start(true);
  assert.equal(h.installed.length, 1);
  assert.equal(h.calls.filter(call => call.url.endsWith("/config")).at(-1).options.signal.aborted, true);
  assert.equal(JSON.parse(h.calls.at(-1).options.body).method, "provider.getCapabilities");
  assert.deepEqual(h.logs, []);
  assert.equal(activity.snapshot().foreground, null);
});

test("slow startup uses bounded busy handshakes on the original activity, with prompt cancellation and no refresh retries", async () => {
  for (const exit of ["success", "exhausted", "cancel", "refresh", "long-backoff"]) {
    const activity = createWorkbenchActivity({ delayMs: 0 }), progress = [];
    let attempts = 0;
    const h = harness({ activity, query({ method, id }) {
      if (method === "provider.getCapabilities" && (++attempts < 3 || exit !== "success"))
        return Response.json({ jsonrpc: "2.0", id, error: { code: -32003, message: "Busy",
          data: { code: "PROVIDER_BUSY", retryAfterMs: exit === "long-backoff" ? 60000 : 1 } } });
      return Response.json({ jsonrpc: "2.0", id,
        result: { "provider.getCapabilities": capabilities, "design.getInfo": info, "design.getModuleGraph": graph }[method] });
    } });
    activity.subscribe(({ foreground }) => {
      if (!foreground) return;
      progress.push(foreground.activityId);
      if (exit === "cancel" && foreground.detail === "Waiting for design data") queueMicrotask(() => activity.cancelChannel());
    });
    await h.input.start(exit === "refresh");
    assert.equal(attempts, ["success", "exhausted"].includes(exit) ? 3 : 1);
    assert.equal(h.installed.length, exit === "success" ? 1 : 0);
    assert.equal(new Set(progress).size, 1);
    assert.equal(activity.snapshot().foreground, null);
    assert.equal(h.logs.length, exit === "success" ? 2 : attempts);
    for (const [level, , , details] of h.logs) {
      assert.equal(level, "warning");
      assert.equal(details.code, "provider.busy");
      assert.equal(details.providerMethod, "provider.getCapabilities");
      assert.equal(details.error.cause.code, -32003);
    }
    h.input.dispose();
  }
});

test("provider startup imports immutable IR directly, without generating or persisting source text", async () => {
  const h = harness(); await h.input.start();
  assert.equal(h.installed.length, 1);
  const [text, options] = h.installed[0];
  assert.equal(text, null); assert.equal(options.kind, "netlist"); assert.equal(options.preparedDocument.sourceRevision, 7);
  assert.equal(options.preparedDocument.model.modules[0].name, "top"); assert.ok(Object.isFrozen(options.preparedDocument.model));
  assert.match(options.label, /Memory EDA.*chip.*rev 7/); assert.deepEqual(h.logs, []); h.input.dispose();
});

test("ordinary pages and disabled providers do not import a live document", async () => {
  const ordinary = harness({ search: "" }); await ordinary.input.start(); assert.deepEqual(ordinary.calls, []);
  const disabled = harness({ config: () => Response.json({ enabled: false, protocol: "ngb-provider/1.0" }) });
  await disabled.input.start(); assert.equal(disabled.calls.length, 1); assert.deepEqual(disabled.installed, []);
});

test("empty live startup offers recovery after failure, disabled configuration or user cancellation only", async () => {
  const failure = new Error("provider offline", { cause: new Error("socket closed") });
  for (const result of ["failed", "disabled", "cancelled", "superseded", "disposed"]) {
    const activity = createWorkbenchActivity({ delayMs: 0 });
    let release;
    const h = harness({ activity, context: () => ({ page: "p1" }), config: () => {
      if (result === "failed") throw failure;
      if (result === "disabled") return Response.json({ enabled: false });
      return new Promise(resolve => { release = resolve; });
    } });
    const pending = h.input.start();
    if (result === "cancelled") activity.cancelChannel();
    if (result === "superseded") h.requests.begin();
    if (result === "disposed") h.input.dispose();
    release?.(Response.json({ enabled: true, protocol: "ngb-provider/1.0" }));
    await pending;
    if (result === "superseded" || result === "disposed") assert.deepEqual(h.status, []);
    else assert.match(h.status.at(-1), /Open a netlist or reconnect/);
    assert.equal(h.logs.length, result === "failed" ? 1 : 0);
    if (result === "failed") {
      assert.equal(h.logs[0][3].error, failure);
      assert.equal(h.logs[0][3].operation, "provider.import");
      assert.equal(h.logs[0][3].page, "p1");
    }
    assert.deepEqual(h.installed, []);
    h.input.dispose();
  }
});

test("an initial context query failure stays at the Provider import owner without rejecting the remote bridge", async () => {
  const failure = new Error("active context unavailable");
  const h = harness({ context: () => { throw failure; } });
  await h.input.start(); assert.deepEqual(h.installed, []); assert.deepEqual(h.calls, []);
  assert.equal(h.logs.length, 1); assert.equal(h.logs[0][3].error, failure);
  assert.equal(h.logs[0][3].operation, "provider.import"); assert.equal(h.logs[0][3].code, "provider.import-failed");
  h.input.dispose();
});

test("Provider failure retains the old document and records the original owned failure once", async () => {
  const original = new Error("connection reset", { cause: new Error("original socket cause") });
  const h = harness({ query: async () => { throw original; } }); await h.input.start();
  assert.deepEqual(h.installed, []); assert.equal(h.logs.length, 1);
  const [level, phase, message, details] = h.logs[0];
  assert.equal(details.operation, "provider.request"); assert.equal(details.code, "provider.unreachable");
  assert.equal(details.documentId, "previous"); assert.equal(details.documentRevision, 3);
  assert.equal(details.error.cause, original);
  const log = createProcessLog(); log.append({ level, phase, message, details });
  assert.match(log.toJsonLines(), /original socket cause/); assert.doesNotMatch(log.toJsonLines(), /browser-pair/);
  h.input.dispose();
});

test("superseded configuration response and page disposal cannot install or diagnose an old live source", async () => {
  for (const stop of [h => h.requests.begin(), h => h.input.dispose()]) {
    let release;
    const h = harness({ config: () => new Promise(resolve => { release = resolve; }) });
    const pending = h.input.start(); stop(h); release(Response.json({ enabled: true, protocol: "ngb-provider/1.0" }));
    await pending; assert.deepEqual(h.installed, []); assert.deepEqual(h.logs, []); h.input.dispose();
  }
});

const flush = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function sourceHarness({ installSource } = {}) {
  const listeners = new Set(), requests = createImportRequests();
  const previous = { name: "ordinary", cells: [], ports: [], nets: [], assigns: [] };
  const state = { document: { documentId: "ordinary-file", sourceRevision: 1, model: { modules: [previous] } },
    design: { modules: [previous] }, currentModule: previous, occurrenceContext: null,
    currentSourceLabel: "ordinary file", timing: null, transform: { x: 9, y: 7, scale: 1 }, viewMode: "whole",
    focusedRootNodeIds: [], compare: { active: false, leftModuleName: null, rightModuleName: null,
      occurrenceContexts: { left: null, right: null }, sideTiming: {} } };
  const h = { state, requests, calls: [], installed: [], logs: [], statuses: [], query: null,
    listenerCount: () => listeners.size, notify: () => { for (const listener of [...listeners]) listener(); } };
  const bus = { subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); } };
  h.facade = createRemoteNetlistContext(state, bus, { refreshHierarchy() {},
    applyTiming() { assert.fail("moduleGraph-only Provider must not schedule STA"); },
    logProcess: (...args) => h.logs.push(args) });
  const w = { location: { search: "?provider=1" }, async fetch(url, options) {
    assert.equal(new Headers(options.headers).get("authorization"), "Bearer browser-pair");
    if (url.endsWith("/config")) return Response.json({ enabled: true, protocol: "ngb-provider/1.0" });
    const body = JSON.parse(options.body); h.calls.push(body);
    const custom = await h.query?.(body, options);
    if (custom !== undefined) return custom;
    const result = { "provider.getCapabilities": capabilities, "design.getInfo": info,
      "design.getModuleGraph": graph, "design.cancelRequest": { cancelled: true } }[body.method];
    return Response.json({ jsonrpc: "2.0", id: body.id, result });
  } };
  h.input = createLiveProviderInput({ windowTarget: w, token: "browser-pair", importRequests: requests,
    providerPort: installSource ? { ...h.facade.providerPort, installSource: value =>
      installSource(value, h.facade.providerPort.installSource) } : h.facade.providerPort, context: h.facade.readNetlist,
    async loadText(text, options) {
      h.installed.push({ text, options });
      state.document = options.preparedDocument; state.design = state.document.model;
      state.currentModule = state.design.modules.find(module => module.name === "top");
      state.occurrenceContext = { rootModuleName: "top", occurrencePath: [] }; h.notify();
    }, setStatus: value => h.statuses.push(value), logProcess: (...args) => h.logs.push(args) });
  h.replaceOrdinary = () => {
    requests.begin();
    state.document = { documentId: "another-file", sourceRevision: 2, model: { modules: [previous] } };
    state.design = state.document.model; state.currentModule = previous; state.occurrenceContext = null; h.notify();
  };
  return h;
}

test("live source installation registers a real client; failed refresh preserves its session, registry and requests", async t => {
  const h = sourceHarness(); t.after(() => h.input.dispose());
  await h.input.start();
  const module = h.state.currentModule, source = getProviderModuleSource(module), hierarchy = h.facade.readHierarchy();
  assert.ok(source); assert.equal(source.isCurrent(), true); assert.equal(source.signal.aborted, false);
  assert.equal(hierarchy.kind, "provider-hierarchy"); assert.equal(h.listenerCount(), 2);
  assert.equal(h.installed.length, 1); assert.equal(h.installed[0].text, null);
  const failure = new Error("refresh transport disconnected", { cause: new Error("original socket") });
  h.query = body => { if (body.method === "design.getInfo") throw failure; };
  await h.input.start(true);
  assert.equal(h.installed.length, 1); assert.equal(h.state.currentModule, module);
  assert.equal(getProviderModuleSource(module), source); assert.equal(h.facade.readHierarchy(), hierarchy);
  assert.equal(source.signal.aborted, false); assert.equal(source.isCurrent(), true); assert.equal(h.listenerCount(), 2);
  h.query = null;
  assert.deepEqual(await source.client.request("design.getInfo", {}), info, "The old committed client remains usable after a failed candidate import");
  assert.equal(h.logs.length, 1); const details = h.logs[0][3];
  assert.equal(details.operation, "provider.request"); assert.equal(details.code, "provider.unreachable");
  assert.equal(details.error.cause, failure); assert.equal(details.documentId, h.state.document.documentId); assert.equal(details.documentRevision, 7);
});

test("refreshing an unchanged lazy revision keeps the current deep occurrence live until disposal", async t => {
  const h = sourceHarness();
  t.after(() => h.input.dispose());
  h.query = ({ method, id }) => {
    const result = {
      "provider.getCapabilities": { ...capabilities, capabilities: ["moduleGraph", "hierarchy", "lazyModuleGraph"] },
      "design.getInfo": { ...info, moduleCount: 500 },
      "design.getHierarchy": { designId: "chip", sourceRevision: 7, rootModuleName: "top",
        nodes: [], truncated: false, nextCursor: null }
    }[method];
    if (result) return Response.json({ jsonrpc: "2.0", id, result });
  };
  await h.input.start();
  const top = h.state.currentModule;
  const deep = providerNavigationModule(top, "leaf");
  assert.ok(deep);
  h.state.currentModule = deep;
  h.state.occurrenceContext = { rootModuleName: "top", occurrencePath: ["cpu", "alu"] };
  const before = getProviderModuleSource(deep);
  await h.input.start(true);
  assert.equal(h.installed.length, 1);
  assert.ok(before.signal.aborted);
  const current = getProviderModuleSource(deep);
  assert.ok(current?.isCurrent(), "a deep module must not become an offline stub");
  assert.equal(current.client, getProviderModuleSource(top).client);
  assert.equal((await current.client.request("design.getInfo", {})).sourceRevision, 7);
  assert.ok(!h.state.design.modules.includes(deep));
  assert.deepEqual(h.logs, []);
  h.input.dispose();
  assert.equal(getProviderModuleSource(deep), null);
});

test("same-revision live refresh reuses installed IR and old disposers cannot erase the new registry/source", async t => {
  const h = sourceHarness(); t.after(() => h.input.dispose());
  await h.input.start();
  const module = h.state.currentModule, oldSource = getProviderModuleSource(module), oldHierarchy = h.facade.readHierarchy();
  await h.input.start(true);
  const source = getProviderModuleSource(module);
  assert.equal(h.installed.length, 1, "A same-revision source is not passed through loadText again");
  assert.equal(h.state.currentModule, module); assert.ok(source); assert.notEqual(source, oldSource);
  assert.equal(oldSource.signal.aborted, true); assert.equal(source.signal.aborted, false); assert.equal(source.isCurrent(), true);
  assert.notEqual(h.facade.readHierarchy(), oldHierarchy); assert.equal(h.facade.readHierarchy().kind, "provider-hierarchy");
  oldSource.dispose(); oldHierarchy.dispose();
  assert.equal(getProviderModuleSource(module), source); assert.equal(h.listenerCount(), 2);
  assert.deepEqual(await source.client.request("design.getInfo", {}), info);
  await assert.rejects(oldSource.client.request("design.getInfo", {}), { code: "CANCELLED" });
  assert.deepEqual(h.logs, []);
});

test("a rejected same-revision source installation leaves the previous module lease usable and allows retry", async t => {
  let reject = false;
  const original = new Error("mount unavailable");
  const h = sourceHarness({ installSource(value, install) {
    if (reject) throw original;
    return install(value);
  } });
  t.after(() => h.input.dispose());
  await h.input.start();
  const module = h.state.currentModule, previous = getProviderModuleSource(module), tree = h.facade.readHierarchy();
  reject = true;
  await h.input.start(true);
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0][3].error, original);
  assert.equal(h.logs[0][3].operation, "provider.import");
  assert.equal(previous.signal.aborted, false);
  assert.equal(previous.isCurrent(), true);
  assert.equal(h.facade.readHierarchy(), tree);
  assert.equal(getProviderModuleSource(module), previous);
  assert.deepEqual(await previous.client.request("design.getInfo", {}), info);
  assert.equal(h.listenerCount(), 2);
  reject = false;
  await h.input.start(true);
  assert.equal(previous.signal.aborted, true);
  assert.ok(getProviderModuleSource(module).isCurrent());
  assert.equal(h.listenerCount(), 2);
});

test("ordinary source replacement and whole input disposal cancel active and late refresh queries without reinstalling old IR", async t => {
  for (const stop of [h => h.replaceOrdinary(), h => h.input.dispose()]) {
    const h = sourceHarness(); t.after(() => h.input.dispose());
    await h.input.start(); const module = h.state.currentModule, source = getProviderModuleSource(module);
    const entered = deferred(), late = deferred();
    h.query = body => {
      if (body.method !== "design.getInfo") return;
      entered.resolve(body); return late.promise;
    };
    const pending = h.input.start(true), body = await entered.promise;
    stop(h); await flush();
    late.resolve(Response.json({ jsonrpc: "2.0", id: body.id, result: info }));
    await pending; await flush();
    assert.equal(h.installed.length, 1); assert.equal(getProviderModuleSource(module), null);
    assert.equal(source.signal.aborted, true); assert.equal(source.isCurrent(), false); assert.equal(h.listenerCount(), 1);
    assert.notEqual(h.facade.readHierarchy()?.kind, "provider-hierarchy");
    await assert.rejects(source.client.request("design.getInfo", {}), { code: "CANCELLED" });
    assert.deepEqual(h.logs, [], "Expected cancellation cannot be diagnosed against the replacement source");
  }
});

test("snapshot loader deduplicates hierarchy references and guards whole-import budgets before conversion", async () => {
  const children = [...Array(3)].map((_, index) => ({ isHinst: true, moduleName: index === 1 ? "child" : "top" }));
  const queried = [];
  const client = { async request(method, params) {
    if (method === "provider.getCapabilities") return capabilities;
    if (method === "design.getInfo") return { ...info, moduleCount: 2 };
    queried.push(params.moduleName); return { ...graph, canonicalId: params.moduleName, cells: params.moduleName === "top" ? children : [] };
  } };
  const result = await loadProviderDocument({ client, toDocument: (_info, modules) => modules });
  assert.deepEqual(queried, ["top", "child"]); assert.equal(result.document.length, 2);
  const oversized = { request: async method => method === "provider.getCapabilities" ? capabilities : method === "design.getInfo" ? info :
    { ...graph, cells: [{ pins: Array(PROVIDER_IMPORT_POLICY.maximumObjects).fill({ direction: "input" }) }] } };
  await assert.rejects(loadProviderDocument({ client: oversized, toDocument: () => assert.fail("must not install oversized input") }),
    { code: "provider.invalid-dto" });
});
