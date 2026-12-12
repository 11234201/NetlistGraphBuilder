import test from "node:test";
import assert from "node:assert/strict";
import { createProviderClient, ProviderRequestError, PROVIDER_CLIENT_POLICY, wasProviderRequestReported } from "../../src/platform/provider_client.js";
import { ProviderDtoError, PROVIDER_LIMITS, PROVIDER_ERROR_CODES, normalizeProviderRequest } from "../../src/contracts/data_provider.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { sanitizeLogDetails } from "../../src/foundation/log_details.js";
import { PROVIDER_SNAPSHOT_EXTENSION_CODEC, PROVIDER_SNAPSHOT_EXTENSION_PROTOCOL } from "../../src/contracts/provider_snapshot_extension.js";
import { ProviderSnapshotError } from "../../src/contracts/provider_snapshot.js";

const designInfo = () => ({ designId: "chip", sourceRevision: 7, topModules: ["top"], moduleCount: 2, updatedAt: "2026-12-11T00:00:00Z" });
const emptyModule = () => ({ canonicalId: "top", displayName: "top", escaped: false, designId: "chip", sourceRevision: 7,
  occurrencePath: [], parameterBinding: [], ports: [], nets: [], cells: [], connections: [], assigns: [], diagnostics: [] });
const traceQuery = () => ({ designId: "chip", revision: 7, moduleName: "top", occurrencePath: [], queryKind: "cone",
  roots: [{ canonicalId: "a", displayName: "a", escaped: false, kind: "net", moduleName: "top", occurrencePath: [], signalSpan: null }],
  faninDepth: 1, fanoutDepth: 0, crossHierarchy: false, maxNodes: 10, requestId: "trace-1" });
const response = (request, result) => new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }), { headers: { "content-type": "application/json" } });
const flush = () => new Promise(resolve => setImmediate(resolve));
const snapshotScope = sourceRevision => ({ designId: "chip", sourceRevision, moduleName: "top", rootModuleName: "top", occurrencePath: [] });
const catalogue = () => ({ protocol: PROVIDER_SNAPSHOT_EXTENSION_PROTOCOL, designId: "chip", currentRevision: 7,
  snapshots: [6, 7].map(sourceRevision => ({ info: { ...designInfo(), sourceRevision,
    moduleCount: sourceRevision === 6 ? 1 : 2, updatedAt: `2026-12-11T00:00:0${sourceRevision}Z` } })), truncated: false, nextCursor: null });

function harness(handle, options = {}) {
  const calls = [], logs = [], model = createProcessLog(), timers = new Map();
  let serial = 0;
  const client = createProviderClient({
    fetch: async (url, init) => {
      const request = JSON.parse(init.body);
      calls.push({ url, init, request });
      if (request.method === "design.cancelRequest") return response(request, { cancelled: true });
      return handle(request, init);
    },
    setTimeout(callback, delay) { const id = ++serial; timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    logProcess(level, phase, message, details, entryOptions) {
      logs.push({ level, phase, message, details, entryOptions });
      model.append({ level, phase, message, details });
    }, ...options
  });
  return { client, calls, logs, model, timers, timeout() {
    const timer = [...timers.entries()].find(([, timer]) => timer.delay !== PROVIDER_CLIENT_POLICY.cancelTimeoutMs);
    assert.ok(timer); timers.delete(timer[0]); timer[1].callback();
  } };
}

test("ProviderClient sends JSON-RPC through the local proxy with injected pairing headers and frozen normalized results", async () => {
  let pair = "pair-1";
  const h = harness(request => response(request, designInfo()), { headers: () => ({ Authorization: `Bearer ${pair}` }) });
  const result = await h.client.request("design.getInfo", {}, { context: { documentId: "doc", documentRevision: 7, side: "A", rawText: "DO_NOT_LOG" } });
  assert.equal(result.designId, "chip");
  assert.ok(Object.isFrozen(result.topModules));
  assert.equal(h.calls[0].url, "/api/provider/rpc");
  assert.equal(h.calls[0].init.credentials, "same-origin");
  assert.equal(h.calls[0].init.headers.get("authorization"), "Bearer pair-1");
  assert.equal(h.calls[0].init.headers.get("content-type"), "application/json");
  pair = "pair-2";
  await h.client.request("design.getInfo", {});
  assert.equal(h.calls[1].init.headers.get("authorization"), "Bearer pair-2");
  assert.deepEqual(h.logs, []);
  assert.equal(h.timers.size, 0);
});

test("fetch failures retain their original cause and log once in the captured document/side scope with JSONL-safe context", async () => {
  const original = Object.assign(new Error("Network offline"), { cause: new Error("Socket closed") });
  const h = harness(() => { throw original; }, { headers: { Authorization: "Bearer PRIVATE_PAIR_TOKEN" } });
  const context = { documentId: "doc-7", documentRevision: 7, side: "B", sessionId: "compare:right", rawText: "PRIVATE_NETLIST" };
  let failure;
  await assert.rejects(h.client.request("design.getInfo", {}, { context }), error => {
    failure = error;
    return error.code === "provider.unreachable" && error.cause === original;
  });
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].details.error, failure);
  assert.equal(h.logs[0].details.operation, "provider.request");
  assert.equal(h.logs[0].details.side, "B");
  assert.equal(h.logs[0].details.documentRevision, 7);
  const exported = JSON.parse(h.model.toJsonLines());
  assert.equal(exported.details.error.cause.message, "Network offline");
  assert.match(exported.details.error.cause.stack, /Network offline/);
  assert.equal(exported.details.error.cause.cause.message, "Socket closed");
  assert.doesNotMatch(h.model.toJsonLines(), /PRIVATE_PAIR_TOKEN|PRIVATE_NETLIST|authorization/i);
});

test("invalid DTO params and responses report the original ProviderDtoError without sending malformed requests", async () => {
  const h = harness(request => response(request, { ...designInfo(), sourceRevision: 0 }));
  await assert.rejects(h.client.request("design.getInfo", { rawText: "PRIVATE_NETLIST" }), error => error instanceof ProviderDtoError && error.path === "$.params.rawText");
  assert.equal(h.calls.length, 0);
  assert.equal(h.logs.length, 1);
  await assert.rejects(h.client.request("design.getInfo", {}), error => error instanceof ProviderDtoError && error.path === "$.result.sourceRevision");
  assert.equal(h.logs.length, 2);
  assert.doesNotMatch(h.model.toJsonLines(), /PRIVATE_NETLIST/);
});

test("response IDs and explicit request revisions are verified before returning results", async () => {
  const wrongId = harness(request => response({ id: request.id + "-other" }, designInfo()));
  await assert.rejects(wrongId.client.request("design.getInfo", {}), error => error.path === "$.id");
  const wrongRevision = harness(request => response(request, { designId: "chip", sourceRevision: 8, nodes: [], truncated: false, nextCursor: null }));
  await assert.rejects(wrongRevision.client.request("design.getHierarchy", { designId: "chip", revision: 7,
    parentOccurrencePath: [], depth: 1, limit: 10, cursor: null }), error => error.path === "$.result.sourceRevision");
});

test("busy Provider errors remain recoverable warnings and do not retry or discard a previously available result", async () => {
  let busy = false;
  const h = harness(request => busy ? new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id,
    error: { code: PROVIDER_ERROR_CODES.PROVIDER_BUSY, message: "Optimization pass owns the database", data: { code: "PROVIDER_BUSY", retryAfterMs: 200 } } })) : response(request, designInfo()));
  const old = await h.client.request("design.getInfo", {});
  busy = true;
  await assert.rejects(h.client.request("design.getInfo", {}), error => error instanceof ProviderRequestError && error.code === "provider.busy" && error.retryAfterMs === 200);
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].level, "warning");
  assert.equal(old.sourceRevision, 7);
  assert.equal(h.calls.length, 2);
  busy = false;
  assert.equal((await h.client.request("design.getInfo", {})).sourceRevision, 7);
  assert.equal(h.logs.length, 1);
});

test("Abort immediately rejects, aborts fetch and sends a separate best-effort cancellation for the exact query ID", async () => {
  let late;
  const h = harness(() => new Promise(resolve => { late = resolve; }));
  const abort = new AbortController();
  const pending = h.client.request("design.getInfo", {}, { signal: abort.signal });
  abort.abort(new Error("User cancelled"));
  await assert.rejects(pending, error => error.code === "CANCELLED");
  await flush();
  assert.equal(h.calls[0].init.signal.aborted, true);
  assert.equal(h.calls[1].request.method, "design.cancelRequest");
  assert.equal(h.calls[1].request.params.requestId, h.calls[0].request.id);
  assert.notEqual(h.calls[1].request.id, h.calls[0].request.id);
  late(response(h.calls[0].request, designInfo()));
  await flush();
  assert.deepEqual(h.logs, []);
  assert.equal(h.timers.size, 0);
});

test("independent client realms share a service without request or cancellation ID collisions", async t => {
  const realmA = await import(new URL("../../src/platform/provider_client.js?client-identity-realm-a", import.meta.url));
  const realmB = await import(new URL("../../src/platform/provider_client.js?client-identity-realm-b", import.meta.url));
  const active = new Map(), requests = [], cancelled = [], logs = [];
  const fetch = async (_, init) => {
    const request = JSON.parse(init.body); requests.push(request);
    assert.doesNotThrow(() => normalizeProviderRequest(request));
    if (request.method === "design.cancelRequest") {
      cancelled.push(request.params.requestId); active.delete(request.params.requestId);
      return response(request, { cancelled: true });
    }
    assert.equal(active.has(request.id), false, "The shared service cannot confuse another realm's first request");
    return new Promise(resolve => active.set(request.id, { request, resolve }));
  };
  const a = realmA.createProviderClient({ fetch, logProcess: (...args) => logs.push(args) }),
    b = realmB.createProviderClient({ fetch, logProcess: (...args) => logs.push(args) });
  t.after(() => { a.close(); b.close(); });
  const controller = new AbortController(), first = a.request("design.getInfo", {}, { signal: controller.signal }),
    second = b.request("design.getInfo", {});
  const [left, right] = requests;
  assert.notEqual(left.id, right.id); assert.ok(left.id.length <= 256 && right.id.length <= 256);
  controller.abort(); await assert.rejects(first, { code: "CANCELLED" }); await flush();
  assert.deepEqual(cancelled, [left.id]); assert.equal(active.has(right.id), true);
  const job = active.get(right.id); active.delete(right.id); job.resolve(response(job.request, designInfo()));
  assert.equal((await second).sourceRevision, 7); assert.deepEqual(logs, []);
});

test("UUID, random-values and restricted-host fallback IDs stay within the public request budget", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  const modes = [
    { randomUUID: () => "too-long-".repeat(100), getRandomValues: words => { words.set([1, 2, 3, 4]); return words; } },
    { randomUUID() { throw new Error("restricted UUID"); }, getRandomValues() { throw new Error("restricted random values"); } },
    undefined
  ];
  try {
    for (const [mode, crypto] of modes.entries()) {
      Object.defineProperty(globalThis, "crypto", { configurable: true, value: crypto });
      const realm = await import(new URL(`../../src/platform/provider_client.js?client-identity-fallback-${mode}`, import.meta.url));
      const requests = [], client = realm.createProviderClient({ fetch: async (_, init) => {
        const request = JSON.parse(init.body); requests.push(request);
        normalizeProviderRequest(request); return response(request, designInfo());
      } });
      await client.request("design.getInfo", {}); await client.request("design.getInfo", {});
      assert.notEqual(requests[0].id, requests[1].id);
      assert.ok(requests.every(request => request.id.length > 20 && request.id.length <= 256));
      client.close();
    }
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "crypto", descriptor); else delete globalThis.crypto;
  }
});

test("timeout reports one original deadline failure, sends cancellation, and ignores a late result", async () => {
  let late;
  const h = harness(() => new Promise(resolve => { late = resolve; }));
  const pending = h.client.request("design.getInfo", {});
  h.timeout();
  await assert.rejects(pending, error => error.code === "provider.timeout" && error.cause.name === "TimeoutError");
  await flush();
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].details.code, "provider.timeout");
  assert.equal(h.calls.filter(call => call.request.method === "design.cancelRequest").length, 1);
  late(response(h.calls[0].request, designInfo()));
  await flush();
  assert.equal(h.logs.length, 1);
  assert.equal(h.timers.size, 0);
});

test("trace request IDs remain exact through cancel and duplicate in-flight IDs are rejected", async () => {
  const h = harness(() => new Promise(() => {})), abort = new AbortController();
  const first = h.client.request("design.traceSubgraph", traceQuery(), { signal: abort.signal });
  await assert.rejects(h.client.request("design.traceSubgraph", traceQuery()), error => error.path === "$.params.requestId");
  abort.abort(); await assert.rejects(first, error => error.code === "CANCELLED"); await flush();
  assert.equal(h.calls[0].request.id, "trace-1");
  assert.equal(h.calls[1].request.params.requestId, "trace-1");
  assert.equal(h.logs.length, 1);
});

test("trace replies cannot substitute another root module or occurrence", async () => {
  for (const [changed, path] of [[{ canonicalId: "other" }, "$.result.module.canonicalId"],
    [{ occurrencePath: ["other"] }, "$.result.module.occurrencePath"]]) {
    const h = harness(request => response(request, { designId: "chip", sourceRevision: 7,
      module: { ...emptyModule(), ...changed }, boundaries: [], truncated: false }));
    await assert.rejects(h.client.request("design.traceSubgraph", traceQuery()), error => error.path === path);
  }
});

test("superseded document scopes discard both late success and late failure without attaching errors to the new workspace", async () => {
  let revision = 7, settle;
  const h = harness(() => new Promise((resolve, reject) => { settle = { resolve, reject }; }), {
    isCurrent: context => context.documentRevision === revision
  });
  const context = { documentId: "doc", documentRevision: 7 };
  const first = h.client.request("design.getInfo", {}, { context });
  context.documentRevision = 8; revision = 8;
  settle.resolve(response(h.calls[0].request, designInfo()));
  await assert.rejects(first, error => error.code === "CANCELLED");
  const second = h.client.request("design.getInfo", {}, { context });
  revision = 9;
  settle.reject(new Error("Old job failed"));
  await assert.rejects(second, error => error.code === "CANCELLED");
  assert.equal(h.logs.length, 0);
});

test("close aborts all active queries once and a pre-aborted/closed request never fetches or logs", async () => {
  const h = harness(() => new Promise(() => {}));
  const first = h.client.request("design.getInfo", {}), second = h.client.request("design.getInfo", {});
  h.client.close(); h.client.close();
  await assert.rejects(first, error => error.code === "CANCELLED");
  await assert.rejects(second, error => error.code === "CANCELLED");
  await assert.rejects(h.client.request("design.getInfo", {}), error => error.code === "CANCELLED");
  await flush();
  assert.equal(h.calls.filter(call => call.request.method === "design.cancelRequest").length, 2);
  assert.equal(h.logs.length, 0);
  assert.equal(h.timers.size, 0);
  const another = harness(request => response(request, designInfo())), abort = new AbortController(); abort.abort();
  await assert.rejects(another.client.request("design.getInfo", {}, { signal: abort.signal }), error => error.code === "CANCELLED");
  assert.equal(another.calls.length, 0);
});

test("malformed JSON and invalid UTF-8 retain original parse/decode exceptions as DTO error causes", async () => {
  for (const body of ["{bad json", new Uint8Array([0xff])]) {
    const h = harness(() => new Response(body));
    await assert.rejects(h.client.request("design.getInfo", {}), error => error instanceof ProviderDtoError && error.cause instanceof Error);
    assert.equal(h.logs.length, 1);
    assert.equal(h.logs[0].details.code, "provider.invalid-dto");
    assert.ok(h.logs[0].details.error.cause.stack);
  }
});

test("HTTP failures do not parse response bodies and preserve one bounded status failure", async () => {
  for (const [status, code] of [[500, "provider.unreachable"], [401, "provider.unauthorized"], [504, "provider.timeout"], [503, "provider.busy"]]) {
    const h = harness(() => new Response("PRIVATE_BODY", { status }));
    await assert.rejects(h.client.request("design.getInfo", {}), error => error.code === code);
    assert.equal(h.logs.length, 1);
    assert.equal(h.logs[0].level, status === 503 ? "warning" : "error");
    assert.doesNotMatch(h.model.toJsonLines(), /PRIVATE_BODY/);
  }
});

test("malformed response previews never leak token/netlist text through Log details or JSONL while callers retain the original SyntaxError", async () => {
  const body = 'PRIVATE_PROVIDER_TOKEN module PRIVATE_NETLIST(input a);\n    at forged (PRIVATE_NETLIST:1:1)';
  const h = harness(() => new Response(body));
  let failure;
  await assert.rejects(h.client.request("design.getInfo", {}), error => {
    failure = error;
    return error instanceof ProviderDtoError && error.cause instanceof SyntaxError;
  });
  assert.ok(wasProviderRequestReported(failure));
  const details = h.model.entries()[0].details;
  assert.equal(details.error.cause.name, "SyntaxError");
  assert.match(details.error.cause.stack, /readJson/);
  assert.equal(details.error.diagnostic.fieldPath, "$");
  assert.doesNotMatch(JSON.stringify(details), /PRIVATE_PROVIDER_TOKEN|PRIVATE_NETLIST|forged/);
  assert.doesNotMatch(h.model.toJsonLines(), /PRIVATE_PROVIDER_TOKEN|PRIVATE_NETLIST|forged/);
  assert.equal(h.logs[0].details.error, failure);
  const outer = new Error("Navigation failed", { cause: failure });
  assert.doesNotMatch(JSON.stringify(sanitizeLogDetails({ error: outer })), /PRIVATE_PROVIDER_TOKEN|PRIVATE_NETLIST|forged/);
  assert.equal(outer.cause, failure);
  assert.doesNotMatch(JSON.stringify(sanitizeLogDetails(failure.cause)), /PRIVATE_PROVIDER_TOKEN|PRIVATE_NETLIST|forged/);
});

test("RPC error messages remain available to callers but cannot leak through outer diagnostic owners", async () => {
  const h = harness(request => Response.json({ jsonrpc: "2.0", id: request.id, error: {
    code: PROVIDER_ERROR_CODES.PROVIDER_BUSY, message: "PRIVATE_PROVIDER_TOKEN PRIVATE_NETLIST",
    data: { code: "PROVIDER_BUSY", retryAfterMs: 200 } } }));
  let failure;
  await assert.rejects(h.client.request("design.getInfo", {}), error => {
    failure = error; return error.code === "provider.busy" && /PRIVATE_NETLIST/.test(error.cause.message);
  });
  assert.equal(h.logs[0].details.error, failure);
  assert.doesNotMatch(h.model.toJsonLines(), /PRIVATE_PROVIDER_TOKEN|PRIVATE_NETLIST/);
  assert.doesNotMatch(JSON.stringify(sanitizeLogDetails({ error: new Error("Outer", { cause: failure }) })), /PRIVATE_PROVIDER_TOKEN|PRIVATE_NETLIST/);
});

test("unknown JSON field names cannot carry response secrets into DTO diagnostics or an outer rethrow", async () => {
  for (const key of ["PRIVATE_PROVIDER_TOKEN", "PRIVATE_PROVIDER_TOKEN\n at forged (PRIVATE_NETLIST:1:1)"]) {
    const h = harness(request => response(request, { ...designInfo(), [key]: true }));
    let original;
    await assert.rejects(h.client.request("design.getInfo", {}), error => {
      original = error; return error instanceof ProviderDtoError && error.path.includes("PRIVATE_PROVIDER_TOKEN");
    });
    assert.equal(h.logs[0].details.error, original);
    assert.equal(h.model.entries()[0].details.error.diagnostic.fieldPath, "$.result.[unknown]");
    assert.doesNotMatch(h.model.toJsonLines(), /PRIVATE_PROVIDER_TOKEN|PRIVATE_NETLIST|forged/);
    assert.doesNotMatch(JSON.stringify(sanitizeLogDetails(new Error("Outer", { cause: original }))), /PRIVATE_PROVIDER_TOKEN|PRIVATE_NETLIST|forged/);
  }
});

test("declared and streamed response byte budgets cancel the body without allocating an oversized graph", async () => {
  for (const declared of [true, false]) {
    let cancelled = 0, reads = 0, released = 0;
    const reader = { read: async () => { reads++; return { value: { byteLength: PROVIDER_LIMITS.maxResponseBytes + 1 }, done: false }; },
      cancel: async () => { cancelled++; }, releaseLock: () => { released++; } };
    const h = harness(() => ({ ok: true, headers: new Headers(declared ? { "content-length": String(PROVIDER_LIMITS.maxResponseBytes + 1) } : {}),
      body: { getReader: () => reader, cancel: async () => { cancelled++; } } }));
    await assert.rejects(h.client.request("design.getInfo", {}), error => error.code === "provider.invalid-dto");
    assert.equal(cancelled, 1);
    assert.equal(reads, declared ? 0 : 1);
    assert.equal(released, declared ? 0 : 1);
  }
});

test("the negotiated response budget limits declared and streamed bytes independently per client", async () => {
  for (const declared of [true, false]) {
    const h = harness(request => {
      if (request.method === "provider.getCapabilities") return response(request, {
        protocol: "ngb-provider/1.0", protocolVersion: "1.0", providerName: "bounded", capabilities: ["moduleGraph"],
        readOnly: true, limits: { maxDepth: 64, maxNodes: 10, maxResponseBytes: 512 }
      });
      const body = response(request, { ...emptyModule(), displayName: "电".repeat(200) });
      if (declared) body.headers.set("content-length", "1024");
      return body;
    });
    const params = { designId: "chip", revision: 7, moduleName: "top", occurrencePath: [], includeLeafCells: true };
    await h.client.request("provider.getCapabilities", {});
    await assert.rejects(h.client.request("design.getModuleGraph", params, { context: { operation: "provider.hydrate" } }),
      error => error instanceof ProviderDtoError && error === h.logs[0].details.error);
    assert.equal(h.logs.length, 1);
    assert.equal(h.logs[0].details.code, "provider.budget-exceeded");
    assert.equal(h.logs[0].details.operation, "provider.hydrate");
    assert.doesNotMatch(h.model.toJsonLines(), /电/);
    const other = harness(request => response(request, { ...emptyModule(), displayName: "电".repeat(200) }));
    assert.equal((await other.client.request("design.getModuleGraph", params)).displayName.length, 200);
  }
});

test("wrong search scope or a stalled cursor is a contract error, not a budget overrun", async () => {
  const hit = { canonicalId: "u", displayName: "u", escaped: false, kind: "cell", signalSpan: null,
    moduleName: "child", occurrencePath: ["u0"] };
  for (const params of [{ kinds: ["net"] }, { occurrencePath: ["other"] }, { cursor: "again" }]) {
    const h = harness(request => response(request, { designId: "chip", sourceRevision: 7, items: [hit],
      truncated: true, nextCursor: "again" }));
    await assert.rejects(h.client.request("design.searchObjects", { designId: "chip", revision: 7, query: "private",
      requestId: "s1", limit: 1, cursor: null, ...params }, { context: { operation: "provider.search" } }), ProviderDtoError);
    assert.equal(h.logs.length, 1);
    assert.equal(h.logs[0].details.code, "provider.invalid-dto");
    assert.equal(h.logs[0].details.operation, "provider.search");
    assert.doesNotMatch(h.model.toJsonLines(), /private|again/);
  }
});

test("a failed diagnostic sink never masks the original request failure", async () => {
  const original = new Error("offline");
  const h = harness(() => { throw original; }, { logProcess() { throw new Error("Log sink unavailable"); } });
  await assert.rejects(h.client.request("design.getInfo", {}), error => error.cause === original);
});

test("large original error chains cannot displace request and document scope from bounded diagnostics", async () => {
  let original = new Error("x".repeat(8000));
  for (let index = 0; index < 6; index++) original = new Error("x".repeat(8000), { cause: original });
  const h = harness(() => { throw original; });
  await assert.rejects(h.client.request("design.getInfo", {}, { context: { documentId: "doc", documentRevision: 7, sessionId: "compare:right", side: "right" } }));
  const details = h.model.entries()[0].details;
  assert.equal(details.documentId, "doc"); assert.equal(details.documentRevision, 7);
  assert.equal(details.sessionId, "compare:right"); assert.equal(details.side, "right");
  assert.ok(details.requestId); assert.equal(details.providerMethod, "design.getInfo"); assert.ok(details.error);
});

test("ProviderClient configuration rejects external paths and invalid timeout policies", () => {
  for (const endpoint of ["http://example.com/rpc", "//example.com/rpc", "/rpc?token=secret", "/rpc#secret"])
    assert.throws(() => createProviderClient({ endpoint }), TypeError);
  for (const timeoutMs of [0, -1, Infinity, "1000", 300001]) assert.throws(() => createProviderClient({ timeoutMs }), TypeError);
});

test("an explicit hierarchy root must be echoed by the Provider response", async () => {
  const client = createProviderClient({ fetch: async (_url, options) => {
    const request = JSON.parse(options.body);
    return Response.json({ jsonrpc: "2.0", id: request.id, result: { designId: "chip", sourceRevision: 1,
      rootModuleName: "other", nodes: [], truncated: false, nextCursor: null } });
  } });
  await assert.rejects(client.request("design.getHierarchy", { designId: "chip", revision: 1, rootModuleName: "top",
    parentOccurrencePath: [], depth: 1, limit: 10, cursor: null }), { code: "provider.invalid-dto", path: "$.result.rootModuleName" });
  client.close();
});

test("snapshot extensions are explicitly injected and retain true historical metadata alongside core methods", async () => {
  const plain = harness(request => response(request, catalogue()));
  await assert.rejects(plain.client.request("design.listRevisions", { designId: "chip", limit: 10, cursor: null }), ProviderDtoError);
  assert.equal(plain.calls.length, 0);
  const h = harness(request => response(request, request.method === "design.getInfo" ? designInfo() : catalogue()), { codecs: [PROVIDER_SNAPSHOT_EXTENSION_CODEC] });
  const result = await h.client.request("design.listRevisions", { designId: "chip", limit: 10, cursor: null });
  assert.deepEqual(result.snapshots.map(row => [row.info.sourceRevision, row.info.moduleCount]), [[6, 1], [7, 2]]);
  assert.ok(Object.isFrozen(result.snapshots[0].info));
  assert.equal((await h.client.request("design.getInfo", {})).sourceRevision, 7);
  assert.deepEqual(h.logs, []);
});

test("extension scope and malformed mapping failures preserve original contract errors and report once", async () => {
  const h = harness(request => response(request, request.method === "design.listRevisions" ? catalogue() : {
    protocol: PROVIDER_SNAPSHOT_EXTENSION_PROTOCOL, mapping: { version: 2, from: snapshotScope(6), to: snapshotScope(7), groups: [] }
  }), { codecs: [PROVIDER_SNAPSHOT_EXTENSION_CODEC] });
  await assert.rejects(h.client.request("design.listRevisions", { designId: "other", limit: 10, cursor: null }), ProviderDtoError);
  assert.equal(h.logs.length, 1); assert.equal(h.logs[0].level, "error");
  let original;
  await assert.rejects(h.client.request("design.getRevisionMapping", { from: snapshotScope(6), to: snapshotScope(7) }, {
    context: { documentId: "historical-left", documentRevision: 6, side: "A" }
  }), error => { original = error; return error instanceof ProviderSnapshotError; });
  assert.equal(h.logs.length, 2); assert.equal(h.logs[1].level, "warning");
  assert.equal(h.logs[1].details.error, original); assert.equal(wasProviderRequestReported(original), true);
  assert.equal(h.logs[1].details.documentId, "historical-left"); assert.equal(h.logs[1].details.side, "A");
  assert.equal(h.model.entries()[1].details.error.code, "compare.mapping-invalid");
});

test("snapshot extension cancellation targets the same request and cannot publish a late mapping", async () => {
  let late;
  const h = harness(() => new Promise(resolve => { late = resolve; }), { codecs: [PROVIDER_SNAPSHOT_EXTENSION_CODEC] });
  const abort = new AbortController(), pending = h.client.request("design.getRevisionMapping", {
    from: snapshotScope(6), to: snapshotScope(7)
  }, { signal: abort.signal });
  abort.abort(); await assert.rejects(pending, { code: "CANCELLED" }); await flush();
  assert.equal(h.calls[0].init.signal.aborted, true);
  assert.equal(h.calls[1].request.params.requestId, h.calls[0].request.id);
  late(response(h.calls[0].request, { protocol: PROVIDER_SNAPSHOT_EXTENSION_PROTOCOL,
    mapping: { version: 1, from: snapshotScope(6), to: snapshotScope(7), groups: [] } }));
  await flush(); assert.deepEqual(h.logs, []); assert.equal(h.timers.size, 0);
});

test("extension configuration cannot override core methods or expand its bounded recoverable list", () => {
  const valid = PROVIDER_SNAPSHOT_EXTENSION_CODEC;
  for (const codecs of [[valid, valid], [{ ...valid, methods: ["design.getInfo"] }],
    [{ ...valid, recoverableMethods: new Array(1000000) }], [{ ...valid, recoverableMethods: ["unknown"] }],
    [{ ...valid, normalizeResponse: null }]]) assert.throws(() => createProviderClient({ codecs }), TypeError);
});
