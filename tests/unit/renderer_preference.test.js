import assert from "node:assert/strict";
import test from "node:test";
import { createRendererPreference } from "../../src/app/renderer_preference.js";
import { createWorkbenchActivity } from "../../src/application/workbench_activity.js";
import { prepareWorkspaceCandidate } from "../../src/app/workspace_candidate_render.js";
import { createProcessLog } from "../../src/app/processLog.js";

function fixture(prepare, sink) {
  const activity = createWorkbenchActivity({ delayMs: 0 });
  const log = createProcessLog();
  const control = new EventTarget();
  const status = [], refreshed = [];
  const views = ["left", "right"].map(side => ({ side, isCurrent: () => true,
    target: { childNodes: [side], replaceChildren(...nodes) { this.childNodes = nodes; } } }));
  const preference = createRendererPreference({ activity, readUrl: () => "?renderer=svg", readControl: () => control,
    readContext: () => ({ documentId: "design", documentRevision: 7, view: "compare" }), readViews: () => views,
    needsBackend: () => true, setStatus: text => status.push(text), refresh: target => refreshed.push(target),
    logProcess: sink || ((level, phase, message, details) => log.append({ level, phase, message, details })),
    stage: (sides, current, options) => prepareWorkspaceCandidate(sides, current, options.onError, { ...options,
      async prepare(view, _current, render) {
        render.onProgress({ phase: "render.canvas", detail: "Drawing", completed: 3, total: 9 });
        await prepare(view, render);
        return { nodes: ["new " + view.side], commit: () => options.commitState(view) };
      }
    }) });
  preference.bind();
  return { preference, activity, control, status, refreshed, views, log };
}

test("cancelling a pending renderer replacement restores the control and both old mounts", async () => {
  const f = fixture((view, { signal }) => {
    if (view.side === "right") return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("late failure")), { once: true });
    });
  });
  f.control.value = "canvas";
  const result = f.preference.set("canvas");
  assert.equal(f.preference.read(), "svg");
  const task = f.activity.snapshot().foreground;
  assert.equal(task.targetId, "rendererSelect");
  assert.equal(task.detail, "A: Drawing · B: Drawing");
  f.activity.cancel(task.activityId);
  assert.equal(f.control.value, "svg");
  await assert.rejects(result, { name: "AbortError" });
  assert.deepEqual(f.views.map(view => view.target.childNodes), [["left"], ["right"]]);
  assert.deepEqual(f.refreshed, []);
  assert.deepEqual(f.status, []);
  assert.deepEqual(f.log.entries(), []);
});

test("renderer preference commits once the entire pair is ready", async () => {
  const f = fixture(() => {});
  assert.equal(await f.preference.set("canvas"), "canvas");
  assert.equal(f.control.value, "canvas");
  assert.equal(f.activity.snapshot().foreground, null);
  assert.deepEqual(f.views.map(view => view.target.childNodes), [["new left"], ["new right"]]);
  assert.deepEqual(f.refreshed, f.views.map(view => view.target));
});

test("active renderer failure is logged once with context and a broken sink preserves the original error", async () => {
  const error = new Error("paint failed", { cause: new Error("no surface") });
  const fail = view => { if (view.side === "right") throw error; };
  const f = fixture(fail);
  await assert.rejects(f.preference.set("canvas"), value => value === error);
  assert.equal(f.preference.read(), "svg");
  assert.equal(f.activity.snapshot().foreground, null);
  const records = f.log.entries();
  assert.equal(records.length, 1);
  const { details } = records[0];
  assert.equal(details.code, "render.backend-select-failed");
  assert.equal(details.operation, "render.backend.select");
  assert.equal(details.phase, "render.canvas");
  assert.equal(details.side, "right");
  assert.equal(details.documentId, "design");
  assert.equal(details.documentRevision, 7);
  assert.equal(details.error.cause.message, "no surface");
  assert.ok(details.activityId);
  assert.equal(JSON.parse(f.log.toJsonLines()).details.error.message, error.message);
  const broken = fixture(fail, () => { throw new Error("sink failed"); });
  await assert.rejects(broken.preference.set("canvas"), value => value === error);
});
