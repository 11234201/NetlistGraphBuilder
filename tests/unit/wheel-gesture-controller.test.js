import assert from "node:assert/strict";
import test from "node:test";
import { createWheelGestureController } from "../../src/ui/wheel_gesture_controller.js";
import { createLatestFrameScheduler } from "../../src/ui/frameScheduler.js";
import { registerViewportHost } from "../../src/ui/viewport_host.js";
import { canPersistCanvasView } from "../../src/ui/canvas_gesture_lifecycle.js";
import { createDebouncedPersistence } from "../../src/application/debounced_persistence.js";

function fixture({ onApply = () => {}, composited = false, canvasViewport = false, hidden = false, mixed = false } = {}) {
  const frames = new Map(), timers = new Map(), applied = [], events = [], classes = new Set(), delays = [];
  const mount = { classList: { contains: name => name === "schematic-mount" }, closest: () => hidden ? {} : null };
  const children = canvasViewport ? [mount] : [];
  if (mixed) children.push({ ...mount });
  if (canvasViewport) registerViewportHost(mount, { backend: "canvas", setGesturePreview() {}, isCompositedViewport: () => true });
  let next = 0;
  const canvas = { ownerDocument: { defaultView: new EventTarget() }, querySelector: () => composited, children, classList: {
      add(name) { classes.add(name); events.push("start"); },
      remove(name) { classes.delete(name); events.push("end"); }
    } };
  const controller = createWheelGestureController({
    canvas,
    apply(sample) { onApply(sample); applied.push({ ...sample }); events.push("apply"); },
    onSettled() { events.push("persist"); },
    schedulerFactory: (callback) => createLatestFrameScheduler(callback, {
      requestFrame(task) { frames.set(++next, task); return next; },
      cancelFrame(id) { frames.delete(id); }
    }),
    timers: { setTimeout(task, delay) { delays.push(delay); timers.set(++next, task); return next; },
      clearTimeout(id) { timers.delete(id); } }
  });
  return { canvas, controller, frames, timers, applied, events, classes, delays,
    queue(value = {}) { controller.queue({ mode: "single", clientX: 1, clientY: 2, deltaY: -1, ...value }); },
    frame() { const ready = [...frames.entries()]; for (const [id, task] of ready) if (frames.delete(id)) task(); },
    idle() { const ready = [...timers.entries()]; for (const [id, task] of ready) if (timers.delete(id)) task(); }
  };
}

test("a visible Canvas viewport uses its quiet interval without changing SVG or hidden views", () => {
  for (const [options, expected] of [[{}, [140]], [{ canvasViewport: true }, [96, 24]],
    [{ canvasViewport: true, mixed: true }, [96]], [{ canvasViewport: true, hidden: true }, [140]]]) {
    const f = fixture(options);
    f.queue(); f.frame(); f.frame();
    assert.deepEqual(f.delays, expected);
    f.controller.cancel();
  }
});

test("a previous pending save waits for the wheel owner even after the Canvas preview ends", () => {
  const f = fixture({ canvasViewport: true });
  let delayed, reads = 0, writes = 0;
  const storage = createDebouncedPersistence({
    canFlush: () => canPersistCanvasView(f.canvas),
    schedule(callback) { delayed = callback; return 1; },
    cancel() { delayed = null; },
    readSnapshot() { return ++reads; },
    save() { writes++; return { ok: true }; }
  });
  storage.request();
  f.queue(); f.frame(); f.frame();
  const [settle, preview] = f.timers.values();
  preview();
  assert.equal(f.classes.size, 0);
  delayed();
  assert.deepEqual([reads, writes], [0, 0]);
  settle(); f.frame(); f.frame();
  delayed();
  assert.deepEqual([reads, writes], [1, 1]);
  f.queue(); f.controller.cancel();
  assert.equal(canPersistCanvasView(f.canvas), true);
});

test("blur cancels queued wheel input and stale timers while settling a displayed zoom once", () => {
  for (const state of ["queued", "preview", "resumed", "confirmation", "cancelled"]) {
    const f = fixture({ canvasViewport: true });
    f.queue();
    if (state !== "queued") { f.frame(); f.frame(); }
    const [settle, preview] = f.timers.values();
    if (state === "resumed") { preview(); f.queue({ deltaY: 1 }); }
    if (state === "confirmation") { f.idle(); f.frame(); }
    if (state === "cancelled") f.controller.cancel();
    f.canvas.ownerDocument.defaultView.dispatchEvent(new Event("blur"));
    preview?.(); settle?.(); f.frame(); f.idle(); f.frame();
    assert.equal(f.applied.length, state === "queued" ? 0 : 1);
    assert.equal(f.events.filter(value => value === "persist").length, ["queued", "cancelled"].includes(state) ? 0 : 1);
    assert.equal(f.classes.size + f.frames.size + f.timers.size, 0);
    assert.equal(canPersistCanvasView(f.canvas), true);
  }
});

test("Canvas can restore pixels between bursts without saving or settling superseded wheel input", () => {
  const f = fixture({ canvasViewport: true });
  f.queue(); f.frame(); f.frame();
  const [oldSettle, oldPreview] = f.timers.values();
  f.queue(); oldPreview(); oldSettle();
  assert.deepEqual(f.events, ["start", "apply"]);
  f.frame(); f.frame();
  const preview = [...f.timers.values()].at(-1);
  preview();
  assert.deepEqual(f.events, ["start", "apply", "apply", "end"]);
  f.queue(); f.frame(); f.frame(); f.idle(); f.frame(); f.frame();
  assert.deepEqual(f.events.slice(4), ["start", "apply", "end", "persist"]);
  f.queue(); f.frame(); f.frame();
  const late = [...f.timers.values()];
  f.controller.cancel();
  late.forEach(callback => callback());
  assert.equal(f.events.filter(value => value === "persist").length, 1);
});

test("wheel controller coalesces one target and flushes before switching canvases", () => {
  const f = fixture();
  f.queue(); f.queue({ clientX: 3, clientY: 4 });
  f.queue({ mode: "compare", side: "left", clientX: 5, clientY: 6, deltaY: 1 });
  assert.deepEqual(f.applied[0], { mode: "single", clientX: 3, clientY: 4, deltaY: -1, steps: -2 });
  f.frame(); f.frame(); f.idle();
  assert.equal(f.applied[1].steps, 1);
  assert.deepEqual(f.events, ["start", "apply", "apply", "end", "persist"]);
  assert.equal(f.classes.size, 0);
});

test("a slow zoom frame cannot exhaust the idle interval before it is painted", () => {
  const f = fixture();
  f.queue(); f.idle();
  assert.equal(f.timers.size, 0, "no idle timer while zoom is still queued");
  f.frame(); f.idle();
  assert.equal(f.classes.has("is-view-interacting"), true);
  assert.equal(f.timers.size, 0, "wait for the following frame, not just the transform write");
  f.frame();
  assert.equal(f.timers.size, 1);
  f.idle();
  assert.deepEqual(f.events, ["start", "apply", "end", "persist"]);
});

test("new wheel input invalidates stale settlement without toggling detail classes", () => {
  const f = fixture();
  f.queue(); f.frame(); f.frame();
  const stale = [...f.timers.values()][0];
  f.queue(); stale(); f.idle();
  assert.deepEqual(f.events, ["start", "apply"]);
  f.frame(); f.frame(); f.idle();
  assert.deepEqual(f.events, ["start", "apply", "apply", "end", "persist"]);
});

test("explicit flush commits pending zoom once and cancels all delayed settlement", () => {
  for (const renderedFrames of [0, 1, 2]) {
    const f = fixture();
    f.queue();
    for (let i = 0; i < renderedFrames; i++) f.frame();
    const stale = [...f.timers.values()][0];
    f.controller.flush(); stale?.(); f.frame(); f.idle();
    assert.deepEqual(f.events, ["start", "apply", "end"]);
    assert.equal(f.frames.size + f.timers.size, 0);
  }
});

test("replacement cancellation discards queued zoom and invalidates delayed settlement", () => {
  for (const renderedFrames of [0, 1, 2]) {
    const f = fixture();
    f.queue();
    for (let i = 0; i < renderedFrames; i++) f.frame();
    const stale = [...f.timers.values()][0];
    f.controller.cancel(); f.frame(); f.idle(); stale?.();
    assert.equal(f.applied.length, renderedFrames ? 1 : 0);
    assert.equal(f.classes.size, 0);
    assert.equal(f.frames.size + f.timers.size, 0);
    assert.ok(!f.events.includes("persist"));
    f.queue(); stale?.();
    assert.equal(f.classes.has("is-view-interacting"), true, "old completion cannot end a new gesture");
    f.frame(); f.frame(); f.idle();
    assert.equal(f.events.filter((event) => event === "persist").length, 1);
  }
});

test("a failed viewport apply releases preview styling and scheduled completion", () => {
  const f = fixture({ onApply() { throw new Error("surface unavailable"); } });
  f.queue();
  assert.throws(() => f.frame(), /surface unavailable/);
  f.frame(); f.idle();
  assert.equal(f.classes.size, 0);
  assert.equal(f.frames.size + f.timers.size, 0);
  assert.deepEqual(f.events, ["start", "end"]);
});

test("wheel releases its owner and transient class if a preview host fails", () => {
  for (const failOnStart of [true, false]) {
    const f = fixture({ canvasViewport: true });
    const failure = new Error("preview failure");
    registerViewportHost(f.canvas.children[0], {
      backend: "canvas",
      setGesturePreview(_kind, active) { if (active === failOnStart) throw failure; }
    });
    if (failOnStart) assert.throws(() => f.queue(), error => error === failure);
    else {
      f.queue();
      assert.throws(() => f.controller.cancel(), error => error === failure);
    }
    assert.equal(f.classes.size + f.frames.size + f.timers.size, 0);
    assert.equal(canPersistCanvasView(f.canvas), true);
  }
});

test("composited wheel settlement yields to pending input and cancels an obsolete paint confirmation", () => {
  const f = fixture({ composited: true });
  f.queue(); f.frame(); f.frame(); f.idle(); f.frame();
  assert.ok(f.classes.has("is-view-interacting"));
  f.queue(); f.frame(); f.frame(); f.idle();
  assert.ok(!f.events.includes("persist"));
  f.frame(); f.frame();
  assert.deepEqual(f.events, ["start", "apply", "apply", "end", "persist"]);
  f.queue(); f.frame(); f.frame(); f.idle(); f.controller.cancel();
  f.frame(); f.frame();
  assert.equal(f.events.filter((event) => event === "persist").length, 1);
  assert.equal(f.frames.size + f.timers.size, 0);
});
