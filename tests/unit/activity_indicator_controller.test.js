import test from "node:test";
import assert from "node:assert/strict";
import { createWorkbenchActivity } from "../../src/application/workbench_activity.js";
import { createActivityIndicatorController } from "../../src/ui/activity_indicator_controller.js";
import { compareModeSummary, wholeViewLabel } from "../../src/ui/workbench_context_controller.js";
import { readWorkbenchViewContext } from "../../src/app/workbench_view_context.js";

test("Compare mode summary merges only identical applied views and preserves path ownership", () => {
  assert.equal(compareModeSummary("Whole", "Whole"), "A/B · Whole");
  assert.equal(compareModeSummary("Focused · Show Path", "Focused"), "A: Focused + Path · B: Focused");
  assert.equal(compareModeSummary("Search-first", "Hierarchy Overview"), "A: Search-first · B: Overview");
});

class Element extends EventTarget {
  children = new Map();
  textContent = "";
  classList = Object.assign(new Set(), {
    toggle(name, enabled) { enabled ? this.add(name) : this.delete(name); },
    remove(name) { this.delete(name); }
  });
  querySelector(key) {
    if (!this.children.has(key)) this.children.set(key, new Element());
    return this.children.get(key);
  }
  cloneNode() { return new Element(); }
  append(node) { this.last = node; }
  remove() { this.removed = true; }
  setAttribute(name, value) { this[name] = value; }
  removeAttribute(name) { delete this[name]; }
}

function fixture(delayMs = 0) {
  let time = 0, modal = false, callback;
  const now = () => time;
  const document = new Element();
  const get = document.getElementById = document.querySelector.bind(document);
  document.querySelector = () => modal;
  const activity = createWorkbenchActivity({ now, delayMs });
  const windowTarget = Object.assign(new EventTarget(), {
    setInterval(run) { callback = run; return 1; }, clearInterval() { callback = null; }
  });
  const root = get("workspaceActivities");
  get("workspaceMode").textContent = "Focused";
  const controller = createActivityIndicatorController({ activity, document, windowTarget, now });
  return {
    activity, get, root, controller, windowTarget, primary: root.querySelector(".workspace-activity-pill"), secondary: root.last,
    modal(value) { modal = value; }, timer() { return callback; }, advance(ms) { time += ms; callback?.(); },
    escape(options = {}) {
      const event = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape", ...options });
      windowTarget.dispatchEvent(event);
      return event.defaultPrevented;
    }
  };
}

test("pending state starts immediately, supersession clears only the previous target, Escape cancels before reveal", () => {
  const f = fixture(180);
  const first = f.activity.begin({ operation: "view.whole", title: "Whole", targetId: "wholeViewButton" });
  assert.ok(f.root.hidden);
  assert.ok(f.get("wholeViewButton").classList.has("is-pending"));
  const second = f.activity.begin({ operation: "spacing", title: "Cell spacing", targetId: "cellSpacing" });
  assert.equal(first.signal.reason, "superseded");
  f.primary.querySelector("button").dispatchEvent(new Event("click"));
  assert.ok(second.isCurrent(), "a late click on a hidden button must not cancel the next task");
  assert.ok(!f.get("wholeViewButton").classList.has("is-pending"));
  assert.ok(f.get("cellSpacing").classList.has("is-pending"));
  assert.ok(f.escape());
  assert.ok(second.signal.aborted);
  assert.ok(!f.get("cellSpacing").classList.has("is-pending"));
  assert.equal(f.get("statusBar").textContent, "Cancelled Cell spacing · Kept Focused view");
  assert.ok(!f.timer());
  f.controller.dispose();
});

test("provider timer pauses in the back-forward cache and cannot restart after an unload", () => {
  const f = fixture();
  const hide = persisted => f.windowTarget.dispatchEvent(Object.assign(new Event("pagehide"), { persisted }));
  const task = f.activity.begin({ channel: "background", title: "Shell", operation: "provider.background", showWhenIdle: true });
  assert.ok(f.timer());
  hide(true);
  task.update({ detail: "Indexing" });
  f.advance(2400);
  assert.ok(!f.timer());
  f.windowTarget.dispatchEvent(new Event("pageshow"));
  assert.ok(f.timer());
  assert.equal(f.primary.querySelector(".activity-elapsed").textContent, "2s");
  hide(false);
  f.activity.begin({ operation: "navigation", title: "New document" });
  f.windowTarget.dispatchEvent(new Event("pageshow"));
  assert.ok(!f.timer() && f.root.hidden && f.secondary.removed);
  assert.ok(!f.escape());
  f.controller.dispose();
  f.activity.dispose();
});

test("Compare progress, export cancellation, Escape ownership, status and timer teardown are independent", () => {
  const f = fixture();
  const background = f.activity.begin({ channel: "background", title: "Analysis", operation: "analysis" });
  assert.ok(f.root.hidden);
  assert.equal(f.get("activityStatus").textContent, "Analysis · Preparing");
  assert.ok(!f.escape());
  const task = f.activity.begin({ operation: "apply", title: "Compare <A&B>" });
  const output = f.activity.begin({ operation: "export", title: "Export", channel: "export" });
  assert.ok(!f.primary.hidden && !f.secondary.hidden);
  task.update({ phase: "layout", detail: "Layout", completed: 3, total: 7 });
  assert.equal(f.primary.querySelector("progress").value, 3);
  assert.equal(f.primary.querySelector("progress").max, 7);
  task.update({ side: "left", detail: "Routing" });
  task.update({ side: "right", detail: "Layout" });
  assert.equal(f.primary.querySelector("progress").value, undefined);
  assert.equal(f.primary.querySelector(".activity-caption").textContent, "Compare <A&B> · A: Routing · B: Layout");
  assert.equal(f.primary.querySelector("button")["aria-label"], "Cancel Compare <A&B>");
  f.advance(3000);
  assert.equal(f.secondary.querySelector(".activity-elapsed").textContent, "3s");
  f.modal(true);
  assert.ok(!f.escape());
  f.modal(false);
  assert.ok(!f.escape({ isComposing: true }));
  assert.ok(task.isCurrent());
  f.secondary.querySelector("button").dispatchEvent(new Event("click"));
  assert.ok(output.signal.aborted && task.isCurrent());
  assert.ok(f.escape());
  assert.ok(task.signal.aborted && background.isCurrent());
  assert.ok(!f.timer());
  const last = f.activity.begin({ channel: "export", operation: "export", title: "Export" });
  f.controller.dispose();
  assert.ok(!f.timer() && f.secondary.removed && f.root.hidden);
  assert.ok(!f.escape() && last.isCurrent());
  f.activity.dispose();
});

test("provider waits borrow the original pill without taking focus, cancellation or export ownership", () => {
  const f = fixture();
  const wait = f.activity.begin({ channel: "background", title: "Shell", operation: "provider.background",
    detail: "Indexing hierarchy", showWhenIdle: true });
  const caption = f.primary.querySelector(".activity-caption"), button = f.primary.querySelector("button");
  assert.equal(caption.textContent, "Shell · Indexing hierarchy");
  assert.ok(f.primary.classList.has("is-background") && button.hidden && !f.root.hidden);
  button.dispatchEvent(new Event("click"));
  assert.equal(f.escape(), false);
  assert.ok(wait.isCurrent());
  const analysis = f.activity.begin({ channel: "background", operation: "analysis", title: "Analysis" });
  assert.equal(caption.textContent, "Shell · Indexing hierarchy");
  const foreground = f.activity.begin({ title: "Drawing", operation: "view.single" });
  assert.ok(!button.hidden && !f.primary.classList.has("is-background"));
  wait.update({ detail: "Preparing timing" });
  f.advance(3200);
  assert.equal(caption.textContent, "Drawing · Preparing");
  const output = f.activity.begin({ title: "SVG", channel: "export", operation: "export.svg" });
  assert.ok(f.escape() && foreground.signal.aborted && f.primary.hidden && !f.secondary.hidden);
  assert.ok(f.escape() && output.signal.aborted);
  assert.equal(caption.textContent, "Shell · Preparing timing");
  assert.equal(f.primary.querySelector(".activity-elapsed").textContent, "3s");
  wait.finish();
  assert.ok(f.root.hidden && !f.timer() && analysis.isCurrent());
  assert.equal(f.get("activityStatus").textContent, "Analysis · Preparing");
  f.controller.dispose();
  f.activity.dispose();
});

test("large Whole hints track committed Single, Compare and domain counts and clear on a smaller module", () => {
  const state = { fullGraph: { nodes: { length: 14213 } }, compare: { graphs: {}, active: false } };
  let domain = {};
  const { readContext } = readWorkbenchViewContext(state, { moduleHierarchyCurrent: {} }, { context: () => domain });
  assert.equal(wholeViewLabel(readContext()), "Whole module (~14.2k nodes)");
  state.compare.active = true;
  state.compare.fullGraphs = { left: { nodes: { length: 2000 } }, right: { nodes: { length: 3100 } } };
  assert.equal(wholeViewLabel(readContext()), "Whole modules (~5.1k nodes)");
  domain = { wholeNodeCount: 500, compareActive: false };
  assert.equal(wholeViewLabel(readContext()), "Whole module");
});
