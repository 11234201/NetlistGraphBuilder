import assert from "node:assert/strict";
import test from "node:test";
import { createWorkbenchActivity } from "../../src/application/workbench_activity.js";
import { createImportRequests } from "../../src/application/import_requests.js";
import { createRemoteActivity } from "../../src/app/remote_activity.js";
import { createAnalysisCommands } from "../../src/app/remote_analysis_commands.js";
import { createLayoutCommands } from "../../src/app/remote_layout_commands.js";
import { createRemoteFileImport } from "../../src/app/remote_file_import.js";
import { bindRemoteWorkbench } from "../../src/app/remote_workbench.js";
import { getQuickInputPriority } from "../../src/app/quickInput.js";

function fixture() {
  const events = [];
  const activity = createWorkbenchActivity({ delayMs: 0, onCancelled: event => events.push(event) });
  const remote = createRemoteActivity(activity, "p1");
  const cancel = id => remote.execute({ name: "activity cancel", args: [id] });
  return { remote, activity, events, cancel };
}
const job = { id: "request-1", name: "module open", args: ["top"], opts: {} };

test("activity ownership ends synchronously and cannot capture unrelated user or background work", async () => {
  const { remote, activity, events, cancel } = fixture();
  let owned, background;
  const details = {};
  const execution = remote.execute(job, ({ runActivity }) => runActivity(async () => {
    background = activity.begin({ operation: "auto", channel: "background", title: "Auto" });
    owned = activity.begin({ operation: "view.single", title: "Opening top" });
    owned.update({ phase: "routing" });
    await new Promise(() => {}); // A cancelled callback-based render never calls onRendered.
  }), details);
  const local = activity.begin({ channel: "export", operation: "svg", title: "Local export" });
  assert.equal(owned.read().title, "Remote: Opening top");
  assert.equal(local.read().title, "Local export");
  assert.equal(background.read().title, "Auto");
  assert.equal((await cancel("wrong")).cancelled, false);
  assert.ok(owned.isCurrent());
  assert.deepEqual(await cancel(job.id), { requestId: job.id, cancelled: true });
  await assert.rejects(execution, { name: "AbortError" });
  assert.ok(!owned.isCurrent() && owned.signal.aborted && local.isCurrent() && background.isCurrent());
  assert.deepEqual(details, { activityId: owned.activityId, phase: "routing" });
  assert.equal(events.length, 1);
  assert.equal(events[0].requestId, job.id);
  assert.equal(events[0].command, job.name);
  assert.equal(events[0].page, "p1");
  assert.equal((await cancel(job.id)).cancelled, false);
  assert.throws(() => remote.resume(job.id, () => assert.fail()), { name: "AbortError" });
});

test("activity origin observers cannot break startup or leak a thrown scope to the next task", () => {
  const { activity } = fixture();
  const task = activity.withOrigin({ prefix: "Remote: ", onBegin() { throw new Error("observer failed"); } },
    () => activity.begin({ operation: "command", title: "Remote: Importing" }));
  assert.ok(task.isCurrent());
  assert.equal(activity.snapshot().foreground.title, "Remote: Importing");
  task.finish();
  const original = new Error("opening failed");
  assert.throws(() => activity.withOrigin({ prefix: "Remote: " }, () => { throw original; }), error => error === original);
  assert.equal(activity.begin({ operation: "local", title: "Local" }).read().title, "Local");
});

test("subscriptions, finished callbacks and disposed page continuations cannot acquire remote ownership", async () => {
  const { remote, activity } = fixture();
  let local, start;
  const unsubscribe = activity.subscribe(({ foreground, export: exporting }) => {
    if (foreground && !exporting) local = activity.begin({ operation: "export", channel: "export", title: "Local" });
  });
  await remote.execute(job, ({ runActivity }) => {
    start = runActivity;
    runActivity(() => activity.begin({ operation: "view", title: "Opening" })).finish();
  });
  unsubscribe();
  assert.equal(local.read().title, "Local");
  assert.throws(() => start(() => assert.fail()), { name: "AbortError" });
  const pending = remote.execute(job, () => new Promise(() => {}));
  remote.dispose();
  await assert.rejects(pending, { name: "AbortError" });
  assert.ok(local.isCurrent());
});

test("local supersession rejects stale success without allowing the remote request to cancel its replacement", async () => {
  const { remote, activity, cancel } = fixture();
  let late, run;
  const execution = remote.execute(job, ({ runActivity }) => {
    run = runActivity;
    return runActivity(() => {
      activity.begin({ operation: "view.single", title: "Opening top" });
      return new Promise(resolve => { late = resolve; });
    });
  });
  const local = activity.begin({ operation: "view.single", title: "Local" });
  assert.throws(() => run(() => assert.fail()), { name: "AbortError" });
  assert.equal((await cancel(job.id)).cancelled, false);
  late({ committed: true });
  await assert.rejects(execution, { name: "AbortError" });
  assert.ok(local.isCurrent());
});

test("cancelled multi-file commands retain per-file progress, continuation and cancellation diagnostics", async () => {
  const { remote, activity, events, cancel } = fixture();
  let started;
  const loadingSecond = new Promise(resolve => { started = resolve; });
  const runImport = createRemoteFileImport({
    importRequests: createImportRequests(activity), priority: getQuickInputPriority,
    context: () => ({ mode: "Single", documentVersion: 3 }),
    loadText: async (text, { request, append }) => {
      if (!append) return true;
      started();
      return new Promise(resolve => request.signal.addEventListener("abort", () => resolve(false), { once: true }));
    }
  });
  const files = ["a", "b"].map(name => ({ name: name + ".v", text: `module ${name}(); endmodule` }));
  const execution = remote.execute({ ...job, name: "files import", files }, async command => {
    await Promise.resolve();
    return remote.resume(command.id, () => runImport(command));
  });
  await loadingSecond;
  assert.equal(activity.snapshot().foreground.title, "Remote: Opening files");
  assert.ok((await cancel(job.id)).cancelled);
  await assert.rejects(execution, error => {
    assert.equal(error.code, "CANCELLED");
    assert.equal(error.name, "AbortError");
    assert.deepEqual(error.files.map(row => row.status), ["committed", "uncommitted"]);
    assert.equal(error.continuation.documentVersion, 3);
    return true;
  });
  assert.equal(events[0].operation, "import.remote");
});

test("path SVG capture re-enters command ownership after awaiting path resolution", async () => {
  const { remote, activity, cancel } = fixture();
  let started, commandSignal;
  const exporting = new Promise(resolve => { started = resolve; });
  const runAnalysis = createAnalysisCommands({
    runPathCommand: async () => ({ side: "right" }),
    exportCurrentSvg(side, capture, { signal }) {
      assert.equal(side, "right");
      assert.equal(capture, true);
      commandSignal = signal;
      const task = activity.begin({ operation: "export.svg", title: "Exporting SVG", channel: "export", signal });
      started();
      return new Promise(resolve => task.signal.addEventListener("abort", () => resolve({ text: "late" })));
    }
  });
  const execution = remote.execute({ ...job, name: "path export" }, command => command.runActivity(() => runAnalysis(command)));
  await exporting;
  assert.equal(activity.snapshot().export.title, "Remote: Exporting SVG");
  assert.ok((await cancel(job.id)).cancelled);
  await assert.rejects(execution, { name: "AbortError" });
  assert.equal(commandSignal.aborted, true);
});

test("Golden command forwards its signal and preserves the exact asynchronous failure", async () => {
  const { remote, activity, cancel } = fixture();
  const original = new Error("Golden serialization failed", { cause: new Error("worker unavailable") });
  const layout = createLayoutCommands({ actions: {
    async saveLayoutGolden(capture, { signal, diagnostics }) {
      assert.ok(capture && signal && !diagnostics);
      const task = activity.begin({ operation: "export.golden", title: "Saving Golden", channel: "export", signal });
      assert.equal(task.read().title, "Remote: Saving Golden");
      await Promise.resolve();
      task.finish();
      throw original;
    }
  } });
  await assert.rejects(remote.execute({ ...job, name: "golden save" }, command =>
    command.runActivity(() => layout(command, {}))), error => error === original);
  assert.equal((await cancel(job.id)).cancelled, false);
  assert.equal(activity.snapshot().export, null);
});

test("the two browser lanes retry a lost cancelled receipt without replaying or downloading a late SVG", async () => {
  const { activity, events } = fixture();
  let started, complete, captures = 0, downloads = 0, idleCancelled = 0;
  const exporting = new Promise(resolve => { started = resolve; });
  const receipts = [], errors = [];
  const queue = {
    work: [
      { id: "svg", name: "svg export", args: ["download"], opts: { download: true }, output: true },
      { id: "next", name: "module list", args: [], opts: {} }
    ],
    cancel: [{ id: "stop", name: "activity cancel", args: ["svg"], opts: {} }]
  };
  const element = { append() {}, setAttribute() {}, addEventListener() {}, querySelector: () => element };
  const document = { body: element, createElement: () => element, getElementById: () => element };
  const response = (body, ok = true) => ({ ok, json: async () => body });
  const windowTarget = {
    sessionStorage: { getItem: () => null, setItem() {} },
    location: { hash: "#ngb=token" }, history: { replaceState() {} }, performance: { getEntriesByType: () => [] },
    setTimeout: queueMicrotask, setInterval: () => 0, clearInterval() {}, addEventListener() {},
    async fetch(_path, options) {
      const body = JSON.parse(options.body);
      if (body.op === "join") return response({ page: "p1", connection: "c1", cancelLane: true });
      if (body.op === "poll") {
        if (body.lane === "cancel") await exporting;
        const job = queue[body.lane].shift();
        // An empty interrupt lane stays online while the work lane retries
        // its acknowledgement. PAGE_UNAVAILABLE retires the whole connection.
        if (!job && body.lane === "cancel") return new Promise((_, reject) => {
          options.signal.addEventListener("abort", () => {
            idleCancelled++;
            reject(options.signal.reason);
          }, { once: true });
        });
        return job ? response({ job }) : response({ error: { code: "PAGE_UNAVAILABLE", message: "Closed" } }, false);
      }
      if (body.op === "grant") return response({ granted: true });
      if (body.op === "ack") {
        receipts.push(body);
        if (body.id === "svg" && receipts.filter(row => row.id === "svg").length === 1) {
          complete({ text: "late SVG" });
          throw new Error("Lost acknowledgement");
        }
        return response({});
      }
      throw new Error("Unexpected request " + body.op);
    }
  };
  await bindRemoteWorkbench({ document, windowTarget, activity,
    domainWorkbench: { context: () => ({}), graphs: {} }, modules: () => [{ name: "top" }],
    readNetlist: () => ({ mode: "Single", documentId: "doc-current", moduleName: "top" }),
    exportCurrentSvg(side, capture, { signal }) {
      captures++;
      assert.equal(side, null);
      assert.ok(capture && signal);
      const task = activity.begin({ channel: "export", operation: "export.svg", title: "Exporting SVG", signal });
      task.update({ phase: "edges" });
      started();
      return new Promise(resolve => { complete = resolve; });
    },
    downloadText() { downloads++; }, logProcess(_level, _phase, _message, details) { errors.push(details); },
    setStatus() {}
  });
  assert.deepEqual(receipts.find(row => row.id === "stop").result, { cancelled: true, requestId: "svg" });
  const retries = receipts.filter(row => row.id === "svg");
  assert.equal(retries.length, 2);
  assert.deepEqual(retries[0], retries[1]);
  assert.equal(retries[0].error.code, "CANCELLED");
  assert.equal(retries[0].error.details.phase, "edges");
  assert.equal(retries[0].error.details.activityId, events[0].activityId);
  assert.equal(events[0].requestId, "svg");
  assert.equal(errors.some(item => item.operation === "svg export"), false);
  assert.equal(idleCancelled, 1);
  assert.equal(errors.filter(item => item.code === "PAGE_UNAVAILABLE").length, 1);
  assert.equal(errors.filter(item => item.error?.message === "Lost acknowledgement").length, 1);
  assert.equal(captures, 1);
  assert.equal(downloads, 0);
  assert.deepEqual(receipts.at(-1).result, [{ name: "top" }]);
});
