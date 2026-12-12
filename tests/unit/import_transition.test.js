import test from "node:test";
import assert from "node:assert/strict";
import { createImportRequests } from "../../src/application/import_requests.js";
import { createWorkbenchActivity } from "../../src/application/workbench_activity.js";
import { createInputController } from "../../src/app/input_controller.js";
import { trackWorkspace } from "../../src/app/workspace_activity.js";

test("one import owns reading, parsing and layout, cancellation and supersession settle once", () => {
  const events = [];
  const activity = createWorkbenchActivity({ onCancelled: event => events.push(event) });
  const requests = createImportRequests(activity);
  const old = requests.begin({ operation: "import.netlist" });
  old.update({ phase: "parse", detail: "Parsing" });
  const next = requests.begin({ operation: "import.timing" });
  const nested = trackWorkspace(activity, { signal: next.signal }, {});
  assert.equal(nested.signal, next.signal);
  nested.onProgress({ phase: "layout" }, { jobId: "job:2", documentId: "d", sourceRevision: 4, sessionId: "s" });
  old.finish();
  assert.ok(old.signal.aborted && next.isCurrent());
  assert.equal(events[0].phase, "parse");
  assert.equal(events[0].supersededBy, nested.workspaceActivity.activityId);
  activity.cancelChannel();
  next.cancel();
  assert.equal(events.length, 2);
  assert.equal(events[1].code, "import.timing.cancelled");
  assert.equal(events[1].documentRevision, 4);
  assert.equal(events[1].jobId, "job:2");
  assert.equal(next.signal.aborted, true);
  activity.dispose();
});

test("cancelled import keeps the source, layout policy and old session while a new revision is prepared", async () => {
  const activity = createWorkbenchActivity();
  const request = createImportRequests(activity).begin({ operation: "import.netlist" });
  const old = { documentId: "document:primary", sourceRevision: 8 };
  const oldModule = { name: "original" };
  const state = { document: old, currentModule: oldModule, currentSource: "old",
    design: { modules: [oldModule] }, compare: { active: false } };
  const layoutPolicy = { spacing: { topPadding: 84 } };
  let queued;
  const controller = createInputController({ state, elements: {}, activity, services: {
    singleViewSession: { readState: () => ({ layoutPolicy }), readQuery: () => ({ viewMode: "whole" }) },
    renderCurrentModuleGraph(options) { queued = options; }, logProcess() {}, setStatus() {}
  } });
  const pending = controller.loadDesign("module replacement(input a,output y); assign y=a; endmodule", "next.v", null,
    { signal: request.signal, onDesignParsed() { throw new Error("must not leave the previous workspace"); } });
  assert.equal(queued.viewCandidate.importSession("single").unitId, "replacement");
  assert.equal(queued.viewCandidate.single.document.sourceRevision, 9);
  assert.equal(queued.viewCandidate.single.layoutPolicy.spacing.topPadding, 0);
  assert.equal(state.document, old);
  assert.equal(state.currentModule, oldModule);
  request.cancel();
  queued.onCancelled();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(state.currentSource, "old");
  assert.equal(layoutPolicy.spacing.topPadding, 84);
  assert.equal(activity.snapshot().foreground, null);
});

test("malformed Golden and netlist imports do not replace the previous document", async () => {
  const log = [];
  const old = { documentId: "old", sourceRevision: 8 };
  const state = { document: old };
  const controller = createInputController({ state, services: {
    logProcess(_level, _phase, _message, details) { log.push(details); }, setStatus() {}
  } });
  assert.throws(() => controller.loadDesign("invalid", "invalid.v"));
  assert.equal(log.at(-1).operation, "import.netlist");
  assert.ok(log.at(-1).error.stack);
  assert.equal(log.at(-1).documentRevision, 8);
  assert.equal(log.at(-1).recovery, "retained-previous-view");
  await assert.rejects(async () => controller.loadQuickInputText("{", { kind: "golden" }));
  assert.equal(log.at(-1).operation, "import.golden");
  assert.ok(log.at(-1).error.cause instanceof SyntaxError);
  assert.equal(state.document, old);
});
