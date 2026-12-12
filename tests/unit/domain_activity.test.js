import assert from "node:assert/strict";
import test from "node:test";
import { createDomainWorkspace } from "../../src/application/domain_workspace.js";
import { createWorkbenchActivity } from "../../src/application/workbench_activity.js";
import { createWorkspaceServices } from "../../src/app/workspace_services.js";
import { aigViewActivity, trackDomainActivity } from "../../src/app/domain_activity.js";
import { createAigFileInput } from "../../src/app/aig_source_actions.js";
import { createDefaultDomainRegistry } from "../../src/bootstrap/default_domains.js";

const source = { name: "test.blif", text: ".model test\n.inputs a b\n.outputs y\n.names a b y\n11 1\n.end" };
const restore = { focus: { viewMode: "search-first" } };
const nextView = { focus: { viewMode: "whole" } };
test("the dedicated AIG picker releases a failed read and ignores a cancelled read", async () => {
  const { importRequests } = createWorkspaceServices();
  const logged = [], finished = [], failure = new Error("file read failed");
  let request;
  const read = createAigFileInput({
    beginImport() { return request = importRequests.begin(); },
    finishImport: value => finished.push(value), hasWorkspace: () => true,
    diagnostics: { failure: (...args) => logged.push(args) },
    open() { assert.fail("a cancelled or unread input must never reach the parser"); }
  });
  const event = text => ({ target: { files: [{ name: "broken.blif", text }] } });
  const pending = read(event(async () => "ignored"));
  request.cancel();
  await pending;
  assert.equal(logged.length, 0);
  await read(event(async () => { throw failure; }));
  assert.equal(logged.length, 1);
  assert.equal(logged[0][0], failure);
  assert.equal(logged[0][2], "aig.file.read");
  assert.equal(logged[0][3].retainedPreviousView, true);
  assert.equal(finished.length, 2);
});

function fixture(render, onCommit = () => true) {
  const { documents, viewSessions, workspaceJobs, importRequests } = createWorkspaceServices();
  const cancelled = [];
  const activity = createWorkbenchActivity({ delayMs: 0, onCancelled: event => cancelled.push(event) });
  const workspace = createDomainWorkspace({ documents, sessions: viewSessions, jobs: workspaceJobs,
    registry: createDefaultDomainRegistry(), layout: { version: "test", render }, onCommit });
  return { workspace, activity, importRequests, cancelled, documents, viewSessions };
}

test("AIG Whole cancellation terminates the layout job and retains the Search-first workspace", async () => {
  let entered, jobSignal, rejectLayout;
  const ready = new Promise(resolve => { entered = resolve; });
  const f = fixture((_dot, { signal }) => new Promise((_resolve, reject) => {
    jobSignal = signal; rejectLayout = reject; entered();
  }));
  const previous = await f.workspace.open("aig", source, restore);
  const request = f.importRequests.begin();
  const task = trackDomainActivity(f.activity, request, aigViewActivity("aig.whole.layout", "Whole"));
  const errors = [];
  const result = f.workspace.relayout(nextView, details => errors.push(details), task);
  await ready;
  assert.equal(f.activity.snapshot().foreground.targetId, "wholeViewButton");
  assert.equal(task.read().phase, "layout");
  f.activity.cancel(task.activityId);
  assert.ok(jobSignal.aborted && request.signal.aborted);
  rejectLayout(new Error("delayed Graphviz failure"));
  assert.equal(await result, null);
  assert.deepEqual(errors, []);
  assert.equal(f.cancelled.length, 1);
  assert.equal(f.cancelled[0].code, "aig.whole.layout.cancelled");
  assert.ok(f.cancelled[0].jobId);
  assert.equal(f.cancelled[0].documentId, previous.document.documentId);
  assert.equal(f.workspace.read(), previous);
  assert.equal(f.viewSessions.list().length, 1);
  task.finish();
});

test("AIG menu abort cancels the shared activity and detached render, nested imports keep their owner", async () => {
  let entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const f = fixture(null, (_value, _restore, _current, progress) => new Promise(resolve => {
    progress.signal.addEventListener("abort", () => resolve(false), { once: true });
    entered();
  }));
  const request = f.importRequests.begin();
  const task = trackDomainActivity(f.activity, request);
  const result = f.workspace.open("aig", source, restore, undefined, null, task);
  await ready;
  assert.equal(task.read().phase, "render");
  request.cancel();
  assert.equal(await result, null);
  assert.equal(f.activity.snapshot().foreground, null);
  assert.equal(f.documents.list().length, 0);
  const parent = f.activity.begin({ operation: "batch" });
  const nested = trackDomainActivity(f.activity, { signal: parent.signal, isCurrent: parent.isCurrent });
  nested.finish();
  assert.ok(parent.isCurrent());
  parent.finish();
});

test("an active AIG failure keeps the original exception, phase and candidate session", async () => {
  const failure = new Error("Graphviz failed", { cause: new Error("bad geometry") });
  const f = fixture(() => { throw failure; });
  const previous = await f.workspace.open("aig", source, restore);
  const task = trackDomainActivity(f.activity, f.importRequests.begin(), aigViewActivity("aig.style.layout", "Standard"));
  let context;
  await assert.rejects(f.workspace.relayout(nextView, value => { context = value; }, task), error => error === failure);
  assert.equal(context.activityId, task.activityId);
  assert.equal(context.phase, "layout");
  assert.equal(context.documentId, previous.document.documentId);
  assert.notEqual(context.sessionId, previous.sessionId);
  assert.equal(context.recovery, "retained-previous-view");
  assert.equal(f.workspace.read(), previous);
  task.finish();
  assert.equal(f.activity.snapshot().foreground, null);
});
