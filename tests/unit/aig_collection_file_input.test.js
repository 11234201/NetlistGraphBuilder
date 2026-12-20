import assert from "node:assert/strict";
import test from "node:test";
import { createAigCollectionFileInput, createAigSourceActions } from "../../src/app/aig_source_actions.js";
import { createAigCollection } from "../../src/app/aig_collection.js";
import { createImportRequests } from "../../src/application/import_requests.js";
import { createDomainWorkspaceDiagnostics } from "../../src/app/domain_workspace_diagnostics.js";
import { createProcessLog } from "../../src/app/processLog.js";

const event = files => ({ target: { files, value: "selected-file" } });
const workspace = id => ({ document: { domainId: "aig", documentId: id, sourceRevision: 1 },
  sessionId: id + ":session", analysisScopeLabel: "whole", analysisModel: { nodes: [], edges: [] } });

function fixture({ addGraphs, logProcess } = {}) {
  const requests = createImportRequests(), log = createProcessLog(), statuses = [], originals = [], added = [];
  let active = workspace("original-document"), lastRequest;
  const diagnostics = createDomainWorkspaceDiagnostics({ readWorkspace: () => active,
    readSession: () => ({ viewMode: "whole" }), setStatus: message => statuses.push(message),
    logProcess(level, phase, message, details) {
      originals.push(details.error);
      if (logProcess) return logProcess(level, phase, message, details);
      log.append({ level, phase, message, details });
    } });
  const handle = createAigCollectionFileInput({
    beginImport() { lastRequest = requests.begin(); return lastRequest; }, diagnostics,
    hasWorkspace: () => Boolean(active),
    addGraphs: addGraphs || (async (inputs, request) => { added.push({ inputs, request }); })
  });
  return { handle, requests, log, statuses, originals, added,
    replaceWorkspace: id => { active = workspace(id); }, cancel: () => lastRequest.cancel() };
}

test("pasted AIGs retain their own initial view when activated immediately or later", async () => {
  const requests = createImportRequests(), activated = [];
  const collection = createAigCollection({
    validate: () => "blif", render() {},
    activate(source, view, request) {
      activated.push(view);
      collection.commit(source, view.graphId, request);
    }
  });
  const { imports } = createAigSourceActions({ collection, addGraphs: collection.add });
  const append = (label, deferLayout, presentationPolicy) => imports.openAigText("sample", {
    label, append: true, request: requests.begin(), deferLayout, presentationPolicy
  });
  await append("first.blif", true);
  const policy = { viewStyle: "standard" };
  await append("next.blif", false, policy);
  assert.equal(activated.length, 1);
  assert.equal(activated[0].focus.viewMode, "search-first");
  await collection.switchTo("next.blif", requests.begin());
  assert.equal(activated[1].focus.viewMode, "whole");
  assert.deepEqual(activated[1].presentationPolicy, policy);
  await collection.switchTo("first.blif", requests.begin());
  assert.equal(activated[2].focus.viewMode, "search-first");
});

test("failed AIG paste describes the owning graph once and ignores cancelled or superseded failures", async () => {
  const requests = createImportRequests(), contexts = [];
  const error = new Error("invalid BLIF");
  const collection = createAigCollection({ validate() { throw error; }, render() {} });
  collection.commit({ name: "original.blif", text: "original" });
  const graphId = collection.active();
  const { imports } = createAigSourceActions({ collection, addGraphs: collection.add, isActive: () => true });
  for (const stage of ["current", "cancelled", "superseded"]) {
    const request = requests.begin();
    const pending = imports.openAigText("invalid", { label: "bad.blif", append: true, request,
      deferLayout: true, onFailureContext: context => { contexts.push(context); throw new Error("diagnostic failed"); } });
    if (stage === "cancelled") request.cancel();
    if (stage === "superseded") requests.begin();
    await assert.rejects(pending, caught => caught === error);
    assert.equal(collection.active(), graphId);
    assert.equal(collection.list().length, 1);
  }
  assert.deepEqual(contexts, [{ operation: "aig.collection.add", domainId: "aig", graphId,
    fileName: "bad.blif", viewMode: "search-first", retainedPreviousView: true }]);
});

test("obsolete or cancelled Add AIG read failures do not replace the current status or log ownership", async () => {
  for (const cancel of [false, true]) {
    const app = fixture();
    let reject;
    const selected = event([{ name: "old.blif", text: () => new Promise((_resolve, fail) => { reject = fail; }) }]);
    const pending = app.handle(selected);
    assert.equal(selected.target.value, "");
    if (cancel) app.cancel();
    else { app.requests.begin(); app.replaceWorkspace("replacement-document"); }
    app.statuses.push("New workspace ready");
    reject(new Error("old file failed to read"));
    await pending;
    assert.deepEqual(app.statuses, ["New workspace ready"]);
    assert.equal(app.log.size, 0);
    assert.deepEqual(app.added, []);
  }
});

test("obsolete successful Add AIG reads do not enter the collection", async () => {
  const app = fixture();
  let resolve;
  const pending = app.handle(event([{ name: "old.blif", text: () => new Promise(done => { resolve = done; }) }]));
  app.requests.begin();
  resolve("old source text");
  await pending;
  assert.deepEqual(app.added, []);
  assert.deepEqual(app.statuses, []);
  assert.equal(app.log.size, 0);
});

test("current Add AIG read failures retain the original error, request, actual file and initiating document in JSONL", async () => {
  const app = fixture();
  const original = Object.assign(new Error("read failed", { cause: new Error("device unavailable") }), { code: "READ_FAILED" });
  let reject;
  const files = Array.from({ length: 12 }, (_, index) => ({ name: `input-${index}.blif`, text: async () => "source" }));
  let started;
  const reading = new Promise(resolve => { started = resolve; });
  files[9].text = () => new Promise((_resolve, fail) => { reject = fail; started(); });
  const pending = app.handle(event(files));
  await reading;
  app.replaceWorkspace("later-document");
  reject(original);
  await pending;
  assert.equal(app.log.size, 1);
  assert.equal(app.originals[0], original);
  const { details } = app.log.entries()[0];
  assert.equal(details.operation, "aig.collection.add");
  assert.equal(details.code, "READ_FAILED");
  assert.equal(details.documentId, "original-document");
  assert.equal(details.sessionId, "original-document:session");
  assert.equal(details.fileName, "input-9.blif");
  assert.equal(details.fileCount, 12);
  assert.equal(details.fileNames.length, 8);
  assert.equal(details.retainedPreviousView, true);
  assert.match(details.requestId, /^aig-collection-input:\d+$/);
  assert.equal(details.error.stack, original.stack);
  assert.equal(details.error.cause.message, "device unavailable");
  assert.deepEqual(JSON.parse(app.log.toJsonLines()).details, details);
  assert.match(app.statuses[0], /input-9\.blif: read failed/);
  assert.deepEqual(app.added, []);
});

test("Add AIG forwards successful reads once and distinguishes cancellation from current validation failures", async () => {
  const app = fixture();
  const files = [{ name: "a.blif", text: async () => "a" }, { name: "b.blif", text: async () => "b" }];
  await app.handle(event(files));
  assert.deepEqual(app.added[0].inputs, [{ name: "a.blif", text: "a" }, { name: "b.blif", text: "b" }]);
  assert.equal(app.added[0].request.isCurrent(), true);
  assert.equal(app.log.size, 0);
  const abort = fixture({ addGraphs: async () => { throw new DOMException("cancelled", "AbortError"); } });
  await abort.handle(event(files));
  assert.deepEqual(abort.statuses, []);
  assert.equal(abort.log.size, 0);
  const original = new Error("invalid graph");
  const invalid = fixture({ addGraphs: async () => { throw original; } });
  await invalid.handle(event(files));
  assert.equal(invalid.originals[0], original);
  assert.equal(invalid.log.entries()[0].details.fileName, undefined, "a batch validation error does not invent a failed filename");
  assert.deepEqual(invalid.log.entries()[0].details.fileNames, ["a.blif", "b.blif"]);
  const failedSink = fixture({ logProcess() { throw new Error("log sink failed"); } });
  await failedSink.handle(event([{ name: "failed.blif", text: async () => { throw original; } }]));
  assert.equal(failedSink.originals[0], original);
  assert.match(failedSink.statuses[0], /invalid graph/);
});
