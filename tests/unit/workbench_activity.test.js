import test from "node:test";
import assert from "node:assert/strict";
import { createWorkbenchActivity } from "../../src/application/workbench_activity.js";
import { createWorkspaceExecution } from "../../src/application/workspace_execution.js";
import { createBrowserActivity, trackWorkspace } from "../../src/app/workspace_activity.js";

test("fast work stays hidden, each channel owns its lifetime and only a current handle may publish", () => {
  const timers = new Set(), cancelled = [], states = [];
  const activity = createWorkbenchActivity({
    schedule(fn, delay) { assert.equal(delay, 180); timers.add(fn); return fn; },
    unschedule: fn => timers.delete(fn), onCancelled: details => cancelled.push(details)
  });
  activity.subscribe(() => { throw Error("observer"); });
  const unsubscribe = activity.subscribe(value => states.push(value));
  const short = activity.begin({ operation: "view.fast" });
  short.finish();
  assert.equal(timers.size, 0);
  assert.ok(states.every(state => !state.foreground?.visible));
  const first = activity.begin({ operation: "view.mode.whole" });
  const exporting = activity.begin({ operation: "export.svg", channel: "export" });
  const background = activity.begin({ channel: "background" });
  const second = activity.begin({ operation: "view.mode.focused" });
  for (const tick of timers) tick();
  assert.equal(first.signal.reason, "superseded");
  assert.equal(first.update({ phase: "late" }), false);
  assert.equal(cancelled[0].supersededBy, second.activityId);
  assert.equal(states.at(-1).foreground.visible, true);
  assert.throws(() => { states.at(-1).foreground.title = ""; }, TypeError);
  second.update({ phase: "render", detail: "SVG", completed: 3, total: 5 });
  assert.equal(second.read().indeterminate, false);
  second.update({ phase: "layout", total: Infinity });
  assert.equal(second.read().indeterminate, true);
  assert.equal(second.read().completed, undefined);
  assert.equal(activity.cancelChannel(), true);
  assert.equal(cancelled[1].code, "view.mode.focused.cancelled");
  assert.ok(exporting.isCurrent() && background.isCurrent());
  unsubscribe();
  activity.dispose();
  assert.equal(timers.size, 0);
  assert.ok(background.signal.aborted && exporting.signal.aborted);
});

test("Compare reports both sides, rejects late events and releases listeners after cancellation", () => {
  const reports = [], logged = [];
  const activity = createBrowserActivity((...args) => { logged.push(args); throw Error("log sink"); });
  const options = trackWorkspace(activity, {}, {}, true);
  const jobs = { start({ onProgress, sessionId }) {
    reports.push(detail => onProgress({ phase: "layout", detail }, { jobId: "job:1", sessionId }));
    return { promise: new Promise(() => {}), cancel() {} };
  } };
  const tasks = ["left", "right"].map(side => ({ side, beginComputation: () => ({ sessionId: side }) }));
  createWorkspaceExecution({ jobs }).execute({ ...options, tasks, provider: { executionMode: "async" } });
  reports[0]("Routing");
  reports[1]("Layout");
  const saved = activity.snapshot().foreground;
  assert.equal(saved.detail, "A: Routing · B: Layout");
  assert.ok(Object.isFrozen(saved.sides.right));
  assert.equal(activity.cancel(saved.activityId), true);
  reports[1]("Stale");
  assert.equal(activity.snapshot().foreground, null);
  assert.equal(logged.length, 1);
  assert.equal(logged[0][0], "debug");
  assert.equal(logged[0][3].jobId, "job:1");
  assert.equal(logged[0][3].phase, "layout");
  assert.equal(logged[0][3].recovery, "retained-previous-view");
});

test("a retry and an import reuse the parent signal without cancelling their owner", () => {
  const activity = createWorkbenchActivity({ delayMs: 0 });
  const parent = activity.begin({ operation: "import.netlist" });
  const nested = trackWorkspace(activity, { signal: parent.signal }, {});
  assert.equal(trackWorkspace(activity, nested, {}), nested);
  assert.equal(nested.signal, parent.signal);
  const controller = new AbortController();
  const options = trackWorkspace(activity, { signal: controller.signal }, {});
  assert.equal(parent.signal.reason, "superseded");
  controller.abort();
  assert.ok(options.signal.aborted);
  assert.equal(activity.snapshot().foreground, null);
});
