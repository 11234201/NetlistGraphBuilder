import assert from "node:assert/strict";
import test from "node:test";
import { startCanvasPan } from "../../src/ui/canvas_pan_controller.js";
import { canPersistCanvasView } from "../../src/ui/canvas_gesture_lifecycle.js";

function pointerTarget() {
  const listeners = {};
  return {
    listeners,
    classList: { add() {}, remove() {} },
    addEventListener: (type, handler) => { listeners[type] = handler; },
    removeEventListener: (type) => { delete listeners[type]; },
    setPointerCapture() {}, hasPointerCapture: () => true, releasePointerCapture() {}
  };
}

test("shared canvas pan commits frame-coalesced transforms and reports click versus cancel", () => {
  const target = pointerTarget();
  const commits = [];
  const endings = [];
  const svg = {
    viewBox: { baseVal: { x: 0, y: 0, width: 200, height: 100 } },
    getBoundingClientRect: () => ({ width: 200, height: 100 })
  };
  assert.equal(startCanvasPan({
    event: { clientX: 10, clientY: 10, pointerId: 1 }, target, svg,
    transform: { x: 0, y: 0, scale: 1 },
    commit: (value) => commits.push(value),
    onEnd: (value) => endings.push(value)
  }), true);
  target.listeners.pointermove({ clientX: 30, clientY: 20 });
  target.listeners.pointerup({ type: "pointerup" });
  assert.deepEqual(commits.at(-1), { x: 20, y: 10, scale: 1 });
  assert.deepEqual(endings, [{ didPan: true, cancelled: false }]);
});

test("canvas pan rejects missing surfaces", () => {
  assert.equal(startCanvasPan({}), false);
});

test("window blur ends pointer capture and commits only previously applied pan frames", async () => {
  for (const state of ["stationary", "queued", "applied"]) {
    const target = pointerTarget(), endings = [], commits = [];
    const view = new EventTarget();
    target.ownerDocument = { defaultView: view };
    const svg = { viewBox: { baseVal: { width: 200, height: 100 } },
      getBoundingClientRect: () => ({ width: 200, height: 100 }) };
    let resolveFrame;
    const applied = new Promise(resolve => { resolveFrame = resolve; });
    startCanvasPan({ event: { clientX: 10, clientY: 10, pointerId: 1 }, target, svg,
      transform: { x: 0, y: 0, scale: 1 },
      commit(value) { commits.push(value); resolveFrame(); },
      onEnd(value) { endings.push(value); }
    });
    const lateUp = target.listeners.pointerup;
    if (state === "applied") {
      target.listeners.pointermove({ clientX: 30, clientY: 20, pointerId: 1 });
      await applied;
    }
    if (state !== "stationary") target.listeners.pointermove({ clientX: 50, clientY: 40, pointerId: 1 });
    view.dispatchEvent(new Event("blur"));
    lateUp({ type: "pointerup", pointerId: 1 });
    assert.deepEqual(commits, state === "applied" ? [{ x: 20, y: 10, scale: 1 }] : []);
    assert.deepEqual(endings, [{ didPan: state !== "stationary", cancelled: state !== "applied" }]);
    assert.equal(canPersistCanvasView(target), true);
    assert.deepEqual(Object.keys(target.listeners), []);
  }
});

test("a stationary click or sub-threshold motion preserves full detail and viewport", () => {
  for (const move of [null, { clientX: 11, clientY: 11, pointerId: 1 }]) {
    const target = pointerTarget(), endings = [];
    target.classList = {
      add() { assert.fail("click enabled the panning state"); },
      remove() { assert.fail("click changed the panning state"); }
    };
    target.querySelectorAll = () => [{
      hasAttribute: () => false, classList: { toggle() { assert.fail("click changed the SVG preview"); } }
    }];
    const svg = { viewBox: { baseVal: { width: 200, height: 100 } } };
    startCanvasPan({ event: { clientX: 10, clientY: 10, pointerId: 1 }, target, svg,
      transform: { x: 0, y: 0, scale: 1 },
      commit() { assert.fail("click committed a viewport change"); },
      onEnd: value => endings.push(value)
    });
    if (move) target.listeners.pointermove(move);
    target.listeners.pointerup({ type: "pointerup", pointerId: 1 });
    assert.deepEqual(endings, [{ didPan: false, cancelled: false }]);
  }
});

test("pan commits its last frame before restoring details and settles after cleanup", () => {
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
    const target = pointerTarget(), classes = new Set(), events = [];
    target.classList = { add: (name) => classes.add(name), remove: (name) => { classes.delete(name); events.push("restore"); } };
    const svg = { viewBox: { baseVal: { width: 200, height: 100 } }, getBoundingClientRect() {
      assert.ok(classes.has("is-panning"), "size read must precede full-detail restoration");
      return { width: 200, height: 100 };
    } };
    startCanvasPan({ event: { clientX: 10, clientY: 10, pointerId: 1 }, target, svg,
      transform: { x: 0, y: 0, scale: 1 },
      commit(value) { assert.deepEqual(value, { x: 20, y: 10, scale: 1 }); events.push("commit"); },
      onEnd() { assert.equal(classes.size, 0); events.push("settle"); }
    });
    target.listeners.pointermove({ clientX: 30, clientY: 20, pointerId: 1 });
    target.listeners[type]({ type, pointerId: 1 });
    assert.deepEqual(events, ["commit", "restore", "settle"]);
    assert.equal(Object.keys(target.listeners).length, 0);
  }
});
