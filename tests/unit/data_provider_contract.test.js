import test from "node:test";
import assert from "node:assert/strict";
import {
  PROVIDER_PROTOCOL, PROVIDER_PROTOCOL_VERSION, PROVIDER_METHODS, PROVIDER_LIMITS,
  PROVIDER_ERROR_CODES, PROVIDER_SCHEMAS, ProviderDtoError, normalizeProviderParams,
  normalizeProviderResult, normalizeProviderRequest, normalizeProviderResponse, normalizeProviderEvent
} from "../../src/contracts/data_provider.js";
import { sanitizeLogDetails } from "../../src/foundation/log_details.js";

const identity = (canonicalId, escaped = false) => ({ canonicalId, displayName: escaped ? `\\${canonicalId} ` : canonicalId, escaped });
const span = (signalId = "a", left = 7, right = 0) => ({ signalId, left, right });
const reference = (canonicalId = "a", signalSpan = null, escaped = false) => ({ kind: "reference", ...identity(canonicalId, escaped), signalSpan });
const objectRef = () => ({ ...identity("a"), kind: "net", moduleName: "top", occurrencePath: [], signalSpan: span() });
const scope = { designId: "chip", revision: 1, moduleName: "top", occurrencePath: [] };

function moduleGraph() {
  return { ...identity("top"), designId: "chip", sourceRevision: 1, occurrencePath: [], parameterBinding: [],
    ports: [{ ...identity("a"), direction: "input", range: { msb: 7, lsb: 0 }, signalSpan: span() }],
    nets: [{ ...identity("a"), range: { msb: 7, lsb: 0 }, signalSpan: span(), declaredKind: "port" },
      { ...identity("sig[3:0]", true), range: null, signalSpan: null }],
    cells: [{ ...identity("u/add[0]", true), type: "$paramod\\child", isHinst: true, moduleName: "child",
      parameterBinding: [{ ...identity("WIDTH"), value: 4 }], pins: [
        { ...identity("A"), direction: "input", range: { msb: 3, lsb: 0 } },
        { ...identity("Y"), direction: "output", range: null },
        { ...identity("unused"), direction: "unknown", range: null }
      ] }],
    connections: [{ cellId: "u/add[0]", pinId: "A", signal: { kind: "concat", items: [
      { kind: "constant", bits: "0" }, reference("a", span("a", 7, 6)),
      { kind: "repeat", count: 1, item: { kind: "constant", bits: "z" } }
    ] } }, { cellId: "u/add[0]", pinId: "Y", signal: reference("sig[3:0]", null, true) },
    { cellId: "u/add[0]", pinId: "unused", signal: null }],
    assigns: [{ ...identity("alias0"), lhs: reference("a", span("a", 3, 0)), rhs: { kind: "concat", items: [
      reference("a", span("a", 1, 0)), { kind: "constant", bits: "01" }
    ] } }], diagnostics: [] };
}

function examples() {
  return {
    "provider.getCapabilities": { params: {}, result: {
      protocol: PROVIDER_PROTOCOL, protocolVersion: PROVIDER_PROTOCOL_VERSION, providerName: "Mock EDA",
      capabilities: ["hierarchy", "moduleGraph", "traceCone", "timing", "revisionEvents"], readOnly: true,
      limits: { maxNodes: 50000, maxDepth: 64, maxResponseBytes: 32 * 1024 * 1024 }
    } },
    "design.getInfo": { params: {}, result: { designId: "chip", sourceRevision: 1,
      topModules: ["top"], moduleCount: 2, updatedAt: "2026-12-11T00:00:00Z" } },
    "design.getHierarchy": { params: { designId: "chip", revision: 1, parentOccurrencePath: [], depth: 1, limit: 10, cursor: null },
      result: { designId: "chip", sourceRevision: 1, nodes: [{ ...identity("u/add[0]", true), moduleName: "child",
        canonicalPath: ["u/add[0]"], childCount: 0, leafCount: 20, isCycle: false, parameterBinding: [] }], truncated: false, nextCursor: null } },
    "design.getModuleGraph": { params: { ...scope, includeLeafCells: true }, result: moduleGraph() },
    "design.traceSubgraph": { params: { ...scope, queryKind: "cone", roots: [objectRef()],
      faninDepth: 2, fanoutDepth: 0, crossHierarchy: false, maxNodes: 100, requestId: "trace-1" },
      result: { designId: "chip", sourceRevision: 1, module: moduleGraph(), boundaries: [], truncated: false } },
    "timing.getOverlay": { params: { ...scope, scope: "module", corner: "slow", mode: "functional" },
      result: { designId: "chip", sourceRevision: 1, moduleName: "top", occurrencePath: [], staRunId: "sta-1", corner: "slow",
        mode: "functional", unit: "ns", records: [{ objectRef: objectRef(), slack: -0.1, arrival: 2.5 }],
        paths: [{ ...identity("path-1"), start: objectRef(), end: objectRef(), slack: -0.1, points: [] }] } },
    "design.cancelRequest": { params: { requestId: "trace-1" }, result: { cancelled: true } },
    "events.subscribe": { params: { designId: "chip", sinceRevision: 0 },
      result: { subscribed: true, designId: "chip", sourceRevision: 1 } }
  };
}

function invalid(action, path) {
  assert.throws(action, error => {
    assert.ok(error instanceof ProviderDtoError);
    assert.equal(error.name, "ProviderDtoError");
    assert.equal(error.code, "provider.invalid-dto");
    if (path) assert.equal(error.path, path);
    assert.equal(error.diagnostic.fieldPath, error.path);
    assert.match(error.stack, /ProviderDtoError/);
    return true;
  });
}

test("Provider v1 exposes complete, frozen schemas for seven core methods, optional subscription and search", () => {
  assert.equal(PROVIDER_METHODS.length, 9);
  assert.ok(PROVIDER_METHODS.includes("design.searchObjects"));
  for (const method of PROVIDER_METHODS) {
    assert.ok(PROVIDER_SCHEMAS.params[method]);
    assert.ok(PROVIDER_SCHEMAS.requests[method]);
    assert.ok(PROVIDER_SCHEMAS.results[method]);
    assert.ok(PROVIDER_SCHEMAS.responses[method]);
  }
  assert.equal(PROVIDER_SCHEMAS.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.ok(Object.isFrozen(PROVIDER_SCHEMAS.$defs.cell.properties.pins));
  assert.throws(() => { PROVIDER_SCHEMAS.$defs.cell.properties.type = {}; }, TypeError);
});

for (const [method, example] of Object.entries(examples())) test(`${method} validates params, results and complete JSON-RPC envelopes`, () => {
  const request = { jsonrpc: "2.0", id: 1, method, params: example.params };
  const response = { jsonrpc: "2.0", id: 1, result: example.result };
  assert.deepEqual(normalizeProviderParams(method, example.params), example.params);
  assert.deepEqual(normalizeProviderResult(method, example.result), example.result);
  assert.deepEqual(normalizeProviderRequest(request), request);
  assert.deepEqual(normalizeProviderResponse(method, response), response);
});

test("normalization detaches and freezes data while preserving canonical names, escapes, slices, four-state concatenations and parameter bindings", () => {
  const input = moduleGraph(), result = normalizeProviderResult("design.getModuleGraph", input);
  assert.equal(normalizeProviderResult("design.getModuleGraph", result), result);
  assert.throws(() => normalizeProviderResult("design.getInfo", result), ProviderDtoError);
  assert.throws(() => normalizeProviderResult("design.getModuleGraph", Object.freeze({ ...result, cells: ["bogus"] })), ProviderDtoError);
  assert.notEqual(result, input);
  assert.notEqual(result.cells[0].pins, input.cells[0].pins);
  assert.deepEqual(result, input);
  assert.equal(result.nets[1].canonicalId, "sig[3:0]");
  assert.equal(result.nets[1].range, null);
  assert.equal(result.cells[0].parameterBinding[0].value, 4);
  assert.deepEqual(result.connections[0].signal.items[1].signalSpan, span("a", 7, 6));
  assert.throws(() => { result.connections[0].signal.items.push({}); }, TypeError);
  input.cells[0].pins[0].displayName = "changed";
  assert.equal(result.cells[0].pins[0].displayName, "A");
});

test("the IR boundary can reuse only a fully validated, detached module result", () => {
  const method = "design.getModuleGraph", raw = moduleGraph();
  const { result } = normalizeProviderResponse(method, { jsonrpc: "2.0", id: 1, result: raw });
  assert.equal(normalizeProviderResult(method, result), result);
  assert.ok(Object.isFrozen(result.cells[0].pins[1]));
  assert.notEqual(normalizeProviderResult(method, raw), result);
  const clone = Object.freeze(structuredClone(result));
  assert.notEqual(normalizeProviderResult(method, clone), clone);
  clone.cells[0].moduleName = null;
  invalid(() => normalizeProviderResult(method, clone), "$.result.cells[0].moduleName");
  invalid(() => normalizeProviderResult("design.getInfo", result));
  raw.cells[0].pins[1].range = { msb: 1, lsb: null };
  invalid(() => normalizeProviderResult(method, raw), "$.result.cells[0].pins[1].range.lsb");
  assert.equal(result.cells[0].pins[1].range, null);
});

test("Provider range order, negative indices and escaped brackets remain structural", () => {
  const graph = moduleGraph();
  graph.ports[0].range = { lsb: 7, msb: -2 };
  graph.ports[0].signalSpan = span("a", -2, 7);
  graph.nets[0].range = { msb: -2, lsb: 7 };
  graph.nets[0].signalSpan = null;
  assert.deepEqual(normalizeProviderResult("design.getModuleGraph", graph).ports[0].range, { lsb: 7, msb: -2 });
});

test("Provider path and cone requests require their own endpoints and bounded budgets", () => {
  const query = { ...scope, queryKind: "path", starts: [objectRef()], ends: [objectRef()],
    crossHierarchy: true, maxNodes: 100, requestId: "p-1" };
  assert.deepEqual(normalizeProviderParams("design.traceSubgraph", query), query);
  invalid(() => normalizeProviderParams("design.traceSubgraph", { ...query, ends: [] }), "$.params.ends");
  invalid(() => normalizeProviderParams("design.traceSubgraph", { ...query, roots: [objectRef()] }), "$.params.roots");
  const { starts, ...missing } = query;
  invalid(() => normalizeProviderParams("design.traceSubgraph", missing));
  invalid(() => normalizeProviderParams("design.traceSubgraph", { ...query, maxNodes: 50001 }), "$.params.maxNodes");
  invalid(() => normalizeProviderParams("design.traceSubgraph", { ...query, occurrencePath: Array(65).fill("u") }), "$.params.occurrencePath");
});

test("ordered Provider path checkpoints are optional, typed, ordered and globally bounded", () => {
  const first = { ...objectRef(), canonicalId: "mid0", displayName: "Mid 0", kind: "pin", terminalId: "Y", signalSpan: null },
    second = { ...objectRef(), canonicalId: "a", signalSpan: span("a", 2, 1) };
  const query = { ...scope, queryKind: "path", starts: [objectRef()], ends: [objectRef()],
    crossHierarchy: true, maxNodes: 100, requestId: "ordered-path", through: [first, second] };
  const result = normalizeProviderParams("design.traceSubgraph", query);
  assert.deepEqual(result.through, [first, second]); assert.notEqual(result.through, query.through);
  assert.equal(PROVIDER_LIMITS.maxTraceCheckpoints, 32);
  invalid(() => normalizeProviderParams("design.traceSubgraph", { ...query, through: Array(33).fill(first) }), "$.params.through");
  invalid(() => normalizeProviderParams("design.traceSubgraph", { ...query, through: [{ ...first, kind: "edge" }] }), "$.params.through[0].kind");
  const cone = examples()["design.traceSubgraph"].params;
  invalid(() => normalizeProviderParams("design.traceSubgraph", { ...cone, through: [first] }), "$.params.through");
});

test("all Provider source revisions are positive safe integers without coercion", () => {
  const info = examples()["design.getInfo"].result;
  for (const sourceRevision of [0, -1, 0.1, "1", Number.MAX_SAFE_INTEGER + 1, null])
    invalid(() => normalizeProviderResult("design.getInfo", { ...info, sourceRevision }), "$.result.sourceRevision");
  invalid(() => normalizeProviderParams("design.getModuleGraph", { ...scope, revision: 0, includeLeafCells: true }), "$.params.revision");
});

test("missing identity fields, unknown fields, wrong versions and writable capabilities fail at their precise paths", () => {
  const graph = moduleGraph();
  delete graph.cells[0].escaped;
  invalid(() => normalizeProviderResult("design.getModuleGraph", graph), "$.result.cells[0].escaped");
  invalid(() => normalizeProviderResult("design.getInfo", { ...examples()["design.getInfo"].result, source: "secret" }), "$.result.source");
  const capabilities = examples()["provider.getCapabilities"].result;
  invalid(() => normalizeProviderResult("provider.getCapabilities", { ...capabilities, readOnly: false }), "$.result.readOnly");
  invalid(() => normalizeProviderResult("provider.getCapabilities", { ...capabilities, protocolVersion: "2.0" }), "$.result.protocolVersion");
  invalid(() => normalizeProviderResult("design.getInfo", { ...examples()["design.getInfo"].result, updatedAt: "yesterday" }), "$.result.updatedAt");
  invalid(() => normalizeProviderResult("design.getInfo", { ...examples()["design.getInfo"].result, updatedAt: "2026-99-11T00:00:00Z" }), "$.result.updatedAt");
});

test("JSON-RPC envelopes enforce methods, IDs, response exclusivity and named error codes", () => {
  invalid(() => normalizeProviderRequest({ jsonrpc: "2.0", id: null, method: "design.getInfo", params: {} }), "$.id");
  invalid(() => normalizeProviderRequest({ jsonrpc: "2.0", id: "1", method: "design.delete", params: {} }), "$.method");
  invalid(() => normalizeProviderParams("constructor", {}), "$.method");
  invalid(() => normalizeProviderResponse("design.cancelRequest", { jsonrpc: "2.0", id: 1, result: { cancelled: true },
    error: { code: -32603, message: "Internal error" } }));
  for (const [code, number] of Object.entries(PROVIDER_ERROR_CODES)) {
    const response = { jsonrpc: "2.0", id: "r-1", error: { code: number, message: "Public error", data: { code } } };
    assert.deepEqual(normalizeProviderResponse("design.getInfo", response), response);
  }
  invalid(() => normalizeProviderResponse("design.getInfo", { jsonrpc: "2.0", id: 1,
    error: { code: -32001, message: "Public error", data: { code: "PROVIDER_BUSY" } } }), "$.error.code");
  assert.equal(normalizeProviderResponse("design.getInfo", { jsonrpc: "2.0", id: null,
    error: { code: -32700, message: "Parse error" } }).error.code, -32700);
});

test("prototype pollution keys, inherited prototypes, Symbols, accessors and non-JSON values are rejected without invoking getters", () => {
  for (const key of ["__proto__", "constructor", "prototype"]) {
    const value = JSON.parse(`{"${key}":{}}`);
    invalid(() => normalizeProviderParams("design.getInfo", value), `$.params.${key}`);
  }
  let invoked = false;
  const accessor = Object.defineProperty({}, "secret", { enumerable: true, get() { invoked = true; return "secret"; } });
  invalid(() => normalizeProviderParams("design.getInfo", accessor), "$.params.secret");
  assert.equal(invoked, false);
  for (const input of [Object.create({ inherited: true }), { [Symbol("key")]: true }, new Date(), new Map()])
    invalid(() => normalizeProviderParams("design.getInfo", input), "$.params");
  for (const input of [{ x: undefined }, { x: () => 1 }, { x: 1n }, { x: Infinity }, { x: NaN }])
    invalid(() => normalizeProviderParams("design.getInfo", input), "$.params.x");
  assert.deepEqual(normalizeProviderParams("design.getInfo", Object.create(null)), {});
});

test("cyclic data and sparse arrays fail in the JSON boundary", () => {
  const cyclic = {}; cyclic.x = cyclic;
  invalid(() => normalizeProviderParams("design.getInfo", cyclic), "$.params.x");
  const query = examples()["design.getHierarchy"].params;
  invalid(() => normalizeProviderParams("design.getHierarchy", { ...query, parentOccurrencePath: new Array(1) }), "$.params.parentOccurrencePath[0]");
  const extra = []; extra.extra = true;
  invalid(() => normalizeProviderParams("design.getHierarchy", { ...query, parentOccurrencePath: extra }), "$.params.parentOccurrencePath.extra");
});

test("JSON boundary rejects excessive depth, text and array budgets before traversing huge values", () => {
  let nested = {};
  for (let index = 0; index <= PROVIDER_LIMITS.maxDepth; index++) nested = { x: nested };
  invalid(() => normalizeProviderParams("design.getInfo", nested));
  invalid(() => normalizeProviderParams("design.getInfo", { x: "x".repeat(PROVIDER_LIMITS.maxStringLength + 1) }), "$.params.x");
  invalid(() => normalizeProviderParams("design.getInfo", { x: new Array(PROVIDER_LIMITS.maxArrayLength + 1) }), "$.params.x");
});

test("unsafe property names in nested records are rejected while canonical names remain lossless values", () => {
  const graph = moduleGraph();
  graph.cells[0].parameterBinding.push(JSON.parse('{"canonicalId":"x","displayName":"x","escaped":false,"constructor":1,"value":1}'));
  invalid(() => normalizeProviderResult("design.getModuleGraph", graph), "$.result.cells[0].parameterBinding[1].constructor");
  const empty = { ...moduleGraph(), ports: [], cells: [], connections: [], assigns: [] };
  empty.nets = [{ ...identity("constructor"), range: null, signalSpan: null }, { ...identity("__proto__"), range: null, signalSpan: null }];
  assert.equal(normalizeProviderResult("design.getModuleGraph", empty).nets[0].canonicalId, "constructor");
  try { normalizeProviderParams("design.getInfo", { ["x".repeat(1000)]: "secret-value" }); }
  catch (error) {
    assert.ok(error instanceof ProviderDtoError);
    assert.ok(error.path.length < 120);
    assert.doesNotMatch(error.message, /secret-value/);
  }
});

test("signal variants reject bad tags and constant bits with exact field locations", () => {
  const graph = moduleGraph();
  graph.connections[0].signal = { kind: "execute", text: "private source" };
  invalid(() => normalizeProviderResult("design.getModuleGraph", graph), "$.result.connections[0].signal.kind");
  graph.connections[0].signal = { kind: "constant", bits: "2" };
  invalid(() => normalizeProviderResult("design.getModuleGraph", graph), "$.result.connections[0].signal.bits");
});

test("unsafe integer ranges and oversized widths are rejected without bit expansion", () => {
  for (const range of [{ msb: 99999999999999999, lsb: 0 }, { msb: 65536, lsb: 0 },
    { msb: Number.MAX_SAFE_INTEGER, lsb: -Number.MAX_SAFE_INTEGER }]) {
    const graph = moduleGraph(); graph.nets[1].range = range;
    invalid(() => normalizeProviderResult("design.getModuleGraph", graph));
  }
  const graph = moduleGraph();
  graph.connections[0].signal = { kind: "repeat", count: 65536, item: { kind: "constant", bits: "01" } };
  invalid(() => normalizeProviderResult("design.getModuleGraph", graph), "$.result.connections[0].signal");
  graph.connections[0].signal = { kind: "concat", items: Array.from({ length: 65 }, () => ({ kind: "constant", bits: "x".repeat(1024) })) };
  invalid(() => normalizeProviderResult("design.getModuleGraph", graph), "$.result.connections[0].signal");
});

test("module connection validation catches unknown objects, conflicting declarations and duplicate scoped IDs", () => {
  for (const [mutate, path] of [
    [graph => { graph.connections[0].cellId = "missing"; }, "$.result.connections[0].cellId"],
    [graph => { graph.connections[0].pinId = "missing"; }, "$.result.connections[0].pinId"],
    [graph => { graph.connections[0].signal = reference("missing"); }, "$.result.connections[0].signal.canonicalId"],
    [graph => { graph.connections[0].signal = reference("a", span("a", 8, 0)); }, "$.result.connections[0].signal.signalSpan"],
    [graph => { graph.connections[0].signal = reference("a", span("wrong", 7, 0)); }, "$.result.connections[0].signal.signalSpan.signalId"],
    [graph => { graph.connections[0].signal = reference("sig[3:0]", span("sig[3:0]", 0, 0), true); }, "$.result.connections[0].signal.signalSpan"],
    [graph => { graph.nets[0].range = null; }, "$.result.ports[0]"],
    [graph => { graph.nets.push({ ...graph.nets[0] }); }, "$.result.nets[2].canonicalId"],
    [graph => { graph.cells[0].pins.push({ ...graph.cells[0].pins[0] }); }, "$.result.cells[0].pins[3].canonicalId"],
    [graph => { graph.connections.push({ ...graph.connections[0] }); }, "$.result.connections[3]"],
    [graph => { graph.cells[0].moduleName = null; }, "$.result.cells[0].moduleName"]
  ]) {
    const graph = moduleGraph(); mutate(graph);
    invalid(() => normalizeProviderResult("design.getModuleGraph", graph), path);
  }
});

test("timing metadata is mandatory and real-valued metrics stay finite", () => {
  const overlay = examples()["timing.getOverlay"].result;
  for (const field of ["staRunId", "sourceRevision", "corner", "mode", "unit"]) {
    const copy = { ...overlay }; delete copy[field];
    invalid(() => normalizeProviderResult("timing.getOverlay", copy), `$.result.${field}`);
  }
  invalid(() => normalizeProviderResult("timing.getOverlay", { ...overlay, records: [{ objectRef: objectRef() }] }));
  invalid(() => normalizeProviderResult("timing.getOverlay", { ...overlay, records: [{ objectRef: objectRef(), slack: Infinity }] }), "$.result.records[0].slack");
});

test("empty hierarchy/module results are valid and trace results remain bound to their own design/revision", () => {
  assert.equal(normalizeProviderResult("design.getHierarchy", { designId: "chip", sourceRevision: 1,
    nodes: [], truncated: false, nextCursor: null }).nodes.length, 0);
  const graph = moduleGraph();
  for (const key of ["ports", "nets", "cells", "connections", "assigns"]) graph[key] = [];
  assert.equal(normalizeProviderResult("design.getModuleGraph", graph).cells.length, 0);
  invalid(() => normalizeProviderResult("design.traceSubgraph", { designId: "chip", sourceRevision: 2,
    module: graph, boundaries: [], truncated: false }), "$.result.module.sourceRevision");
});

test("hierarchy pages preserve unique full occurrence paths and parameter identities", () => {
  const result = examples()["design.getHierarchy"].result;
  result.nodes.push({ ...result.nodes[0] });
  invalid(() => normalizeProviderResult("design.getHierarchy", result), "$.result.nodes[1].canonicalPath");
  result.nodes.pop();
  result.nodes[0].parameterBinding = [{ ...identity("P"), value: 1 }, { ...identity("P"), value: 2 }];
  invalid(() => normalizeProviderResult("design.getHierarchy", result), "$.result.nodes[0].parameterBinding[1].canonicalId");
});

test("revision events validate monotonic-capable IDs and detached optional mapping summaries", () => {
  const event = { type: "revision.changed", eventId: 1, designId: "chip", newRevision: 2,
    changeSummary: "One replacement", cellMappingAvailable: true };
  assert.deepEqual(normalizeProviderEvent(event), event);
  invalid(() => normalizeProviderEvent({ ...event, newRevision: 0 }), "$.event.newRevision");
  invalid(() => normalizeProviderEvent({ ...event, eventId: 0 }), "$.event.eventId");
  invalid(() => normalizeProviderEvent({ ...event, type: "selection.changed" }), "$.event.type");
});

test("ProviderDtoError carries bounded structural diagnostics and original stack through the existing diagnostic sanitizer", () => {
  let failure;
  try { normalizeProviderResult("design.getModuleGraph", { ...moduleGraph(), sourceRevision: "SECRET_NETLIST_TEXT" }); }
  catch (error) { failure = error; }
  const details = sanitizeLogDetails({ error: failure, operation: "provider.request", code: failure.code, requestId: "r-1", documentRevision: 1 });
  assert.equal(details.error.name, "ProviderDtoError");
  assert.equal(details.error.code, "provider.invalid-dto");
  assert.match(details.error.stack, /ProviderDtoError/);
  assert.equal(details.error.diagnostic.fieldPath, "$.result.sourceRevision");
  assert.doesNotMatch(JSON.stringify(details), /SECRET_NETLIST_TEXT/);
});

test("optional hierarchy roots disambiguate multiple top modules without changing legacy request shapes", () => {
  for (const method of ["design.getHierarchy", "design.getModuleGraph", "design.traceSubgraph", "timing.getOverlay"]) {
    const example = examples()[method];
    const request = normalizeProviderParams(method, { ...example.params, rootModuleName: "alternate_top" });
    assert.equal(request.rootModuleName, "alternate_top");
    const result = { ...example.result, rootModuleName: "alternate_top" };
    if (method === "design.traceSubgraph") result.module = { ...result.module, rootModuleName: "alternate_top" };
    assert.equal(normalizeProviderResult(method, result).rootModuleName, "alternate_top");
    invalid(() => normalizeProviderParams(method, { ...example.params, rootModuleName: "" }), "$.params.rootModuleName");
    assert.equal(normalizeProviderParams(method, example.params).rootModuleName, undefined);
  }
});

test("derived trace declarations preserve explicit source identities independently of flattened graph IDs", () => {
  const graph = moduleGraph();
  graph.cells[0].sourceRef = { ...identity("leaf[0]", true), kind: "cell", moduleName: "child",
    occurrencePath: ["u/a[0]"], signalSpan: null };
  graph.nets[0].sourceRef = { ...identity("source_a"), kind: "net", moduleName: "child",
    occurrencePath: ["u/a[0]"], signalSpan: span("source_a", 7, 0) };
  const result = normalizeProviderResult("design.getModuleGraph", graph);
  assert.equal(result.cells[0].canonicalId, "u/add[0]");
  assert.equal(result.cells[0].sourceRef.canonicalId, "leaf[0]");
  assert.deepEqual(result.cells[0].sourceRef.occurrencePath, ["u/a[0]"]);
  assert.ok(Object.isFrozen(result.cells[0].sourceRef.occurrencePath));
  const bad = structuredClone(graph); bad.cells[0].sourceRef.kind = "net";
  invalid(() => normalizeProviderResult("design.getModuleGraph", bad), "$.result.cells[0].sourceRef.kind");
  const terminal = structuredClone(graph); terminal.cells[0].sourceRef.terminalId = "A";
  invalid(() => normalizeProviderResult("design.getModuleGraph", terminal), "$.result.cells[0].sourceRef.terminalId");
  const outside = structuredClone(graph); outside.nets[0].sourceRef.signalSpan.left = 8;
  invalid(() => normalizeProviderResult("design.getModuleGraph", outside), "$.result.nets[0].sourceRef.signalSpan");
});
