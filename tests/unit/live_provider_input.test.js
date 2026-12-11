import assert from "node:assert/strict";
import test from "node:test";
import { createLiveProviderInput } from "../../src/app/live_provider_input.js";
import { createImportRequests } from "../../src/application/import_requests.js";
import { loadProviderDocument, PROVIDER_IMPORT_POLICY } from "../../src/application/provider_document_loader.js";
import { createProcessLog } from "../../src/app/processLog.js";

const identity = canonicalId => ({ canonicalId, displayName: canonicalId, escaped: false });
const graph = { ...identity("top"), designId: "chip", sourceRevision: 7, occurrencePath: [], parameterBinding: [],
  ports: [{ ...identity("a"), direction: "input", range: null, signalSpan: null }],
  nets: [{ ...identity("a"), range: null, signalSpan: null }], cells: [], connections: [], assigns: [], diagnostics: [] };
const info = { designId: "chip", sourceRevision: 7, topModules: ["top"], moduleCount: 1, updatedAt: "2026-12-11T00:00:00Z" };
const capabilities = { protocol: "ngb-provider/1.0", protocolVersion: "1.0", providerName: "Memory EDA", readOnly: true,
  capabilities: ["moduleGraph"], limits: { maxNodes: 50000, maxDepth: 64, maxResponseBytes: 32 * 1024 * 1024 } };

function harness({ query, search = "?provider=1", config, context } = {}) {
  const requests = createImportRequests(), installed = [], calls = [], logs = [], status = [];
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
  const input = createLiveProviderInput({ windowTarget: w, token: "browser-pair", importRequests: requests,
    context: context || (() => ({ documentId: "previous", sourceRevision: 3, moduleName: "old", page: "p1" })),
    loadText: async (...args) => { installed.push(args); }, setStatus: value => status.push(value), logProcess: (...args) => logs.push(args) });
  return { input, installed, calls, logs, status, requests };
}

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
