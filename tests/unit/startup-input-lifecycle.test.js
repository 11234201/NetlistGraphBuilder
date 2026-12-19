import assert from "node:assert/strict";
import test from "node:test";
import { createInputController } from "../../src/app/input_controller.js";
import { createAppState } from "../../src/app/appState.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { createImportRequests } from "../../src/application/import_requests.js";
import { createTestViewBridges } from "../helpers/view_session_bridges.js";
import { createDocumentStore } from "../../src/application/document_store.js";
import { createWorkspaceRenderController } from "../../src/app/workspace_render_controller.js";
import { createRenderGeneration } from "../../src/render/renderGeneration.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";

test("live startup leaves an empty canvas for the paired import instead of installing sample timing", async () => {
  const location = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { search: "?provider=1" } });
  try {
    const state = createAppState(DEFAULT_LAYOUT_POLICY), logs = [];
    const controller = createInputController({ state, elements: {}, services: {
      importRequests: createImportRequests(), logProcess: (...args) => logs.push(args)
    } });
    await controller.initializeApplication(null);
    assert.equal(state.currentSource, null);
    assert.ok(!state.graph && !state.timing && !state.currentModule);
    assert.deepEqual(logs, []);
  } finally {
    if (location) Object.defineProperty(globalThis, "location", location);
    else delete globalThis.location;
  }
});

test("a late startup response or failure cannot mutate a newer document or run fallback", async () => {
  const locationDescriptor = Object.getOwnPropertyDescriptor(globalThis, "location");
  const originalFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "location", { configurable: true, value: { search: "?startup=1" } });
  try {
    for (const outcome of ["response", "failure"]) {
      const importRequests = createImportRequests();
      const state = createAppState(DEFAULT_LAYOUT_POLICY);
      const logs = [];
      let resolveFetch, rejectFetch, signal;
      globalThis.fetch = (_url, options) => {
        signal = options.signal;
        // Deliberately ignore abort to also guard transports that complete late.
        return new Promise((resolve, reject) => { resolveFetch = resolve; rejectFetch = reject; });
      };
      const controller = createInputController({ state, elements: {}, services: {
        importRequests, logProcess: (...args) => logs.push(args)
      } });
      const pending = controller.initializeApplication(null);
      const latest = importRequests.begin();
      assert.equal(signal.aborted, true);
      if (outcome === "failure") rejectFetch(new Error("obsolete startup failure"));
      else resolveFetch({ ok: true, json: async () => ({ version: 1,
        inputs: { netlist: { name: "obsolete.v", text: "module obsolete; endmodule" } }, target: {} }) });
      await pending;
      assert.equal(state.currentSource, null);
      assert.deepEqual(logs, []);
      assert.equal(latest.isCurrent(), true);
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (locationDescriptor) Object.defineProperty(globalThis, "location", locationDescriptor);
    else delete globalThis.location;
  }
});

function fallbackHarness(t) {
  const locationDescriptor = Object.getOwnPropertyDescriptor(globalThis, "location"), originalFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "location", { configurable: true, value: { search: "?startup=1" } });
  const startupFailure = new Error("startup transport failed", { cause: new Error("original transport cause") });
  globalThis.fetch = async () => { throw startupFailure; };
  const state = createAppState(DEFAULT_LAYOUT_POLICY), requests = createImportRequests(), log = createProcessLog();
  let startupRequest, renderRequest, resolveStarted, clears = 0;
  const started = new Promise(resolve => { resolveStarted = resolve; });
  const history = [], bridges = createTestViewBridges(state);
  const mount = { querySelector: () => null, replaceChildren() { clears++; } };
  const elements = { mount, searchInput: {}, coneDepthInput: {}, faninDepthInput: {}, fanoutDepthInput: {} };
  const services = new Proxy({ ...bridges,
    importRequests: { begin() { startupRequest = requests.begin(); return startupRequest; } },
    documents: createDocumentStore(), workspaceJobs: { cancelDocument() {} }, netlistFeature: { buildSearchIndex: () => [] },
    renderGeneration: createRenderGeneration(),
    getCurrentLayoutProvider: () => ({ id: DEFAULT_LAYOUT_PROVIDER_ID, label: "Default provider", executionMode: "sync" }),
    selectModule(name) { state.currentModule = state.design.modules.find(module => module.name === name); },
    recordViewHistory: metadata => history.push(metadata),
    logProcess: (level, phase, message, details) => log.append({ level, phase, message, details }),
    workspaceExecution: { execute(request) {
      renderRequest = request;
      request.signal?.addEventListener("abort", () => request.onSettled([{ status: "cancelled" }]), { once: true });
      resolveStarted(request);
    } }
  }, { get: (target, key) => key in target ? target[key] : () => {} });
  services.renderCurrentModuleGraph = createWorkspaceRenderController({ state, elements, services }).renderCurrentModuleGraph;
  const completion = createInputController({ state, elements, services }).initializeApplication(null)
    .then(() => ({ ok: true }), error => ({ ok: false, error }));
  t.after(() => {
    startupRequest?.cancel();
    renderRequest?.onSettled([{ status: "cancelled" }]);
    globalThis.fetch = originalFetch;
    if (locationDescriptor) Object.defineProperty(globalThis, "location", locationDescriptor);
    else delete globalThis.location;
  });
  return { state, log, history, completion, startupFailure, started, requests,
    request: () => startupRequest, clears: () => clears };
}

for (const supersede of [false, true]) test(`startup fallback uses the original request and ignores late work after ${supersede ? "supersession" : "cancellation"}`, { timeout: 5000 }, async t => {
  const h = fallbackHarness(t), render = await h.started;
  assert.equal(render.signal, h.request().signal, "built-in fallback must receive the startup request signal");
  if (supersede) h.requests.begin(); else h.request().cancel();
  assert.equal(render.signal.aborted, true);
  assert.deepEqual(await h.completion, { ok: true }, "expected fallback cancellation settles startup without an unhandled rejection");
  assert.equal(h.clears(), 1);
  const document = h.state.document, policy = h.state.layoutPolicy, graph = h.state.graph;
  const late = { moduleName: "obsolete", nodes: [], edges: [] };
  render.onCommit([{ artifact: { value: { fullGraph: late, autoGraph: late, graph: late, scene: {} } } }]);
  render.onSettled([{ status: "committed" }]); render.onError(new Error("obsolete provider error"), "layout");
  assert.equal(h.state.document, document); assert.equal(h.state.layoutPolicy, policy); assert.equal(h.state.graph, graph);
  assert.deepEqual(h.history, []); assert.equal(h.clears(), 1);
  const errors = h.log.entries({ level: "error" });
  assert.equal(errors.length, 1, "only the original transport failure is an error");
  assert.equal(errors[0].details.code, "startup.failed"); assert.equal(errors[0].details.error.stack, h.startupFailure.stack);
  assert.equal(errors[0].details.error.cause.message, h.startupFailure.cause.message);
  const exported = h.log.toJsonLines().split("\n").filter(Boolean).map(row => JSON.parse(row));
  assert.deepEqual(exported.find(row => row.level === "error").details, errors[0].details);
});

test("startup fallback still propagates a non-cancellation failure with its original exception", { timeout: 5000 }, async t => {
  const h = fallbackHarness(t), render = await h.started;
  const failure = new Error("fallback drawing failed", { cause: new Error("original drawing cause") });
  render.onError(failure, "render");
  const result = await h.completion;
  assert.equal(result.ok, false); assert.equal(result.error, failure);
  const errors = h.log.entries({ level: "error" });
  assert.equal(errors.filter(row => row.details.code === "startup.failed").length, 1);
  const renderErrors = errors.filter(row => row.details.code === "render.mount-failed");
  assert.equal(renderErrors.length, 1); assert.equal(renderErrors[0].details.error.stack, failure.stack);
  assert.equal(renderErrors[0].details.error.cause.message, failure.cause.message);
});
