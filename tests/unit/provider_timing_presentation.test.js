import test from "node:test";
import assert from "node:assert/strict";
import { createProviderTimingPresentation } from "../../src/application/provider_timing_presentation.js";
import { createProcessLog } from "../../src/app/processLog.js";

const flush = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function harness(overrides = {}) {
  const h = { active: true, logs: [], calls: [], captures: [], installed: [], data: [], executions: [], processLog: createProcessLog() };
  const ports = {
    read(scope) { const capture = { ...scope, displayed: true, sessionId: scope.side || "single", original: {} }; h.captures.push(capture); return capture; },
    isCurrent: () => h.active,
    project(capture, dataset) { h.calls.push("project"); return { dataset, graph: { nodes: [], edges: [] } }; },
    begin() { h.calls.push("begin"); return {}; },
    cancelSession() { h.calls.push("cancelSession"); },
    prepare(capture, workspace, current, signal, commit) {
      h.calls.push("prepare"); return { install() { if (!current() || signal.aborted) return false; commit(); return true; } };
    },
    commitState(capture, workspace, dataset) { h.calls.push("commitState"); h.installed.push({ capture, workspace, dataset }); },
    commitDataOnly(capture, dataset) { h.calls.push("commitDataOnly"); h.data.push(dataset); },
    afterCommit() { h.calls.push("afterCommit"); },
    execute(options) {
      h.executions.push(options);
      return (async () => {
        try {
          const results = options.tasks.map(task => { task.beginComputation(); return { artifact: { value: task.run() } }; });
          const candidate = await options.preparePresentation(results);
          if (options.signal.aborted || !candidate?.install()) { options.onSettled([{ status: "cancelled" }]); return; }
          options.onCommit(); options.onSettled([{ status: "committed" }]);
        } catch (error) { options.onError(error, "test-execution"); }
      })();
    },
    reportFailure(error, capture, details) {
      h.logs.push({ error, capture, details }); h.processLog.append({ level: details?.committed ? "warning" : "error", phase: "timing",
        message: "Provider timing presentation failed", details: { operation: "provider.timing.present", code: "timing.provider-presentation-failed", error,
          documentId: capture?.documentId, documentRevision: capture?.documentRevision, ...details } });
    }, ...overrides
  };
  h.service = createProviderTimingPresentation(ports); return h;
}
const scope = extra => ({ documentId: "doc", documentRevision: 1, moduleName: "top", rootModuleName: "top", occurrencePath: [], ...extra });

test("timing presentation schedules only its projection task and commits through the prepared transaction", async () => {
  const h = harness(), dataset = { records: [{ slack: -0.1 }] };
  assert.deepEqual(await h.service.apply(dataset, scope()), { status: "committed" });
  assert.deepEqual(h.calls, ["cancelSession", "begin", "project", "prepare", "commitState", "afterCommit"]);
  assert.equal(h.executions[0].provider.id, "provider-timing-presentation");
  assert.equal(h.executions[0].tasks[0].kind, "provider-timing"); assert.equal(h.installed[0].dataset, dataset);
  assert.deepEqual(h.logs, []); h.service.dispose();
});

test("stale data becomes ineffective before asynchronous presentation and inactive panes install it once without layout", async () => {
  const pending = deferred(), h = harness({ execute() { return pending.promise; } });
  const original = Object.freeze({ records: Object.freeze([{ slack: -1 }]) });
  const dataset = Object.freeze({ allowCriticalHighlight: false, records: Object.freeze([]), sourceTiming: original });
  const controller = new AbortController(), applying = h.service.apply(dataset, scope({ signal: controller.signal }));
  assert.deepEqual(h.data, [dataset]); assert.deepEqual(h.installed, []);
  controller.abort(); assert.deepEqual(await applying, { status: "cancelled" }); pending.resolve();
  assert.equal(original.records[0].slack, -1); assert.deepEqual(h.logs, []); h.service.dispose();
  const hidden = harness({ read: value => ({ ...value, displayed: false }) });
  assert.deepEqual(await hidden.service.apply(dataset, scope({ side: "left" })), { status: "committed" });
  assert.deepEqual(hidden.calls, ["commitDataOnly"]); assert.deepEqual(hidden.executions, []); hidden.service.dispose();
});

for (const failingPort of ["read", "isCurrent", "begin", "project", "cancelSession", "prepare", "commitState", "execute", "commitDataOnly"]) {
  test(`${failingPort} failure retains the original error/cause and is reported once`, async () => {
    const original = new Error(failingPort + " failed", { cause: new Error("underlying original") });
    const h = harness({ [failingPort]() { throw original; } });
    const result = await h.service.apply(failingPort === "commitDataOnly" ? { allowCriticalHighlight: false } : {}, scope());
    assert.equal(result.status, "failed"); assert.equal(result.error, original); assert.equal(result.reported, true);
    assert.equal(h.logs.length, 1); assert.equal(h.logs[0].error, original);
    assert.match(h.processLog.toJsonLines(), /underlying original/); assert.match(h.processLog.toJsonLines(), /provider_timing_presentation\.test\.js/);
    h.service.dispose();
  });
}

test("a committed refresh failure stays explicit and a broken diagnostic sink cannot replace it", async () => {
  const original = new Error("refresh failed"), h = harness({ afterCommit() { throw original; } });
  const result = await h.service.apply({}, scope());
  assert.equal(result.status, "committed"); assert.equal(result.partial, true); assert.equal(result.error, original);
  assert.equal(result.reported, true); assert.equal(h.installed.length, 1); assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].details.committed, true); h.service.dispose();
  const sink = harness({ project() { throw original; }, reportFailure() { throw new Error("sink failed"); } });
  assert.equal((await sink.service.apply({}, scope())).error, original); sink.service.dispose();
});

test("pre-abort, lost scope and disposal suppress late failures and never run a stale commit", async () => {
  const before = new AbortController(); before.abort(); const early = harness();
  assert.deepEqual(await early.service.apply({}, scope({ signal: before.signal })), { status: "cancelled" });
  assert.deepEqual(early.captures, []); early.service.dispose();
  for (const stop of [h => { h.active = false; }, h => h.service.dispose(), h => h.controller.abort()]) {
    const pending = deferred(), controller = new AbortController();
    const h = harness({ prepare: () => pending.promise }); h.controller = controller;
    const applying = h.service.apply({}, scope({ signal: controller.signal, isCurrent: () => h.active }));
    await flush(); stop(h); pending.reject(new Error("old projection failed"));
    assert.deepEqual(await applying, { status: "cancelled" }); assert.deepEqual(h.logs, []); assert.deepEqual(h.installed, []); h.service.dispose();
  }
  const lost = harness({ read() { lost.active = false; throw new Error("old capture failed"); } });
  assert.deepEqual(await lost.service.apply({}, scope({ isCurrent: () => lost.active })), { status: "cancelled" });
  assert.deepEqual(lost.logs, []); lost.service.dispose();
});

test("left/right requests stay independent while legacy A and canonical left cancel the same pane", async () => {
  const h = harness({ execute(options) { h.executions.push(options); } });
  const left = h.service.apply({}, scope({ side: "A" })), right = h.service.apply({}, scope({ side: "right" }));
  assert.equal(h.executions[0].signal.aborted, false); assert.equal(h.executions[1].signal.aborted, false);
  const next = h.service.apply({}, scope({ side: "left" }));
  assert.deepEqual(await left, { status: "cancelled" }); assert.equal(h.executions[1].signal.aborted, false);
  h.service.dispose(); assert.deepEqual(await right, { status: "cancelled" }); assert.deepEqual(await next, { status: "cancelled" });
  assert.deepEqual(await h.service.apply({}, scope()), { status: "cancelled" }); assert.equal(h.executions.length, 3);
  assert.deepEqual(h.logs, []);
});

test("a refresh callback that leaves its source before throwing does not attach an old failure to the new workspace", async () => {
  const h = harness({ afterCommit() { h.active = false; throw new Error("old refresh failed"); } });
  assert.deepEqual(await h.service.apply({}, scope({ isCurrent: () => h.active })), { status: "cancelled" });
  assert.deepEqual(h.logs, []); h.service.dispose();
});
