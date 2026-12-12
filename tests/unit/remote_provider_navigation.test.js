import test from "node:test";
import assert from "node:assert/strict";
import { createMock1mProvider } from "../../tools/mock_1m_provider.mjs";
import { loadProviderDocument } from "../../src/application/provider_document_loader.js";
import { createProviderSearch } from "../../src/application/provider_search.js";
import { createWorkbenchActivity } from "../../src/application/workbench_activity.js";
import { providerDesignToDocument } from "../../src/domains/netlist/provider_ir_adapter.js";
import { getProviderModuleSource, registerProviderModuleSource } from "../../src/domains/netlist/provider_source_registry.js";
import { createRemoteActivity } from "../../src/app/remote_activity.js";
import { runProviderNavigation } from "../../src/app/remote_provider_navigation.js";

const path = ["u_cluster0", "u_tile0", "u_unit1"];
async function fixture(t) {
  const mock = createMock1mProvider({ token: "navigation" });
  t.after(() => mock.close());
  const client = { request: (method, params) => mock.dispatch(method, params) };
  const { document, info, capabilities } = await loadProviderDocument({ client, toDocument: providerDesignToDocument });
  const module = document.model.modules[0];
  const events = [], selections = [], logs = [];
  const activity = createWorkbenchActivity({ onCancelled: event => events.push(event) });
  const remote = createRemoteActivity(activity, "page");
  t.after(() => { remote.dispose(); activity.dispose(); });
  t.after(registerProviderModuleSource(module, { client, documentId: document.documentId, info,
    capabilities: capabilities.capabilities, lazy: { root: "top", limits: capabilities.limits,
      logProcess: (...args) => logs.push(args) } }));
  const view = { documentId: document.documentId, sourceRevision: info.sourceRevision, moduleName: "top",
    rootModuleName: "top", occurrencePath: [] };
  const providerPort = { readSource: () => document, readView: () => ({ ...view }), readProviderModule: () => module };
  const execute = (arg, occurrence) => remote.execute({ id: "lookup", name: "focus replace",
    args: [arg], opts: occurrence ? { occurrence: JSON.stringify(occurrence) } : {} },
    job => runProviderNavigation(job, { providerPort, activity, navigation: () => "focused",
      selectModule(name, options) { selections.push({ name, options }); options.onRendered(); } }));
  const search = createProviderSearch({ source: getProviderModuleSource(module), rootModuleName: "top", isCurrent: () => true });
  return { execute, view, client, remote, activity, events, selections, logs, search, providerPort };
}

test("remote focus retains escaped provider identity when a hit also contains a session ObjectRef", async t => {
  const f = await fixture(t);
  const [hit] = (await f.search("pipe")).items;
  assert.equal(await f.execute(JSON.stringify(hit)), "focused");
  const [root] = f.selections[0].options.providerView.providerRoots;
  assert.equal(root.escaped, true);
  assert.equal(root.displayName, hit.label);
  assert.deepEqual(root.occurrencePath, hit.occurrencePath);
});

test("remote focus rejects conflicting hierarchy roots, occurrences and nested scoped identities", async t => {
  const f = await fixture(t);
  const [hit] = (await f.search("pipe")).items;
  for (const ref of [{ ...hit, rootModuleName: "otherTop" },
    { ...hit, providerObjectRef: { ...hit.providerObjectRef, sourceRevision: 42 } },
    { ...hit, objectRef: { ...hit.objectRef, documentId: "other" } }]) {
    await assert.rejects(f.execute(JSON.stringify(ref)), { code: "STALE_REFERENCE" });
  }
  await assert.rejects(f.execute(JSON.stringify(hit), path), { code: "STALE_REFERENCE" });
  assert.equal(f.selections.length, 0);
});

test("a completed directory lookup cannot navigate a replacement document or a different occurrence", async t => {
  const f = await fixture(t);
  const lookup = f.execute("cell:g100", path);
  f.view.occurrencePath = ["other"];
  await assert.rejects(lookup, { name: "AbortError" });
  const second = f.execute("cell:g100", path);
  const replacement = { ...f.providerPort.readSource() };
  f.providerPort.readSource = () => replacement;
  await assert.rejects(second, { name: "AbortError" });
  assert.deepEqual(f.selections, []);
  assert.equal(f.activity.snapshot().foreground, null);
});

test("manual cancellation reaches in-flight occurrence resolution before any render handle exists", async t => {
  const f = await fixture(t);
  let resolve, signal;
  const promise = new Promise(done => { resolve = done; });
  f.client.request = (method, params, options) => {
    signal = options.signal;
    return promise;
  };
  const lookup = f.execute("cell:g100", path);
  const cancel = await f.remote.execute({ name: "activity cancel", args: ["lookup"] });
  assert.equal(cancel.cancelled, true);
  assert.equal(signal.aborted, true);
  resolve(null);
  await assert.rejects(lookup, { name: "AbortError" });
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].requestId, "lookup");
  assert.equal(f.events[0].code, "provider.hierarchy.cancelled");
  assert.deepEqual(f.logs, []);
  assert.deepEqual(f.selections, []);
});
