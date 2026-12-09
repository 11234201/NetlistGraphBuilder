import assert from "node:assert/strict";
import test from "node:test";
import { createCompareTerminalCentering } from "../../src/app/compare_terminal_centering.js";
import { createViewHistoryTransaction } from "../../src/app/viewHistoryTransaction.js";
import { cancelCanvasGestures } from "../../src/ui/canvas_gesture_lifecycle.js";

function fixture(failure) {
  const listeners = new Map(), callbacks = [], scheduled = new Set(), commits = [], calls = [], log = [];
  const canvas = {
    addEventListener(name, callback, capture) { assert.equal(capture, true); listeners.set(name, callback); },
    removeEventListener(name, callback, capture) {
      assert.equal(capture, true);
      if (listeners.get(name) === callback) listeners.delete(name);
    }
  };
  const history = createViewHistoryTransaction({ commit: event => commits.push(event) });
  let scope = 0;
  const centering = createCompareTerminalCentering({
    readCanvas: () => canvas, readScope: () => [scope],
    select(...args) {
      calls.push(args);
      if (failure && args[2]) throw failure;
    },
    runHistory: history.run, bindHistory({ onRendered }) { return { onRendered: history.bind(onRendered) }; },
    logProcess: (...args) => log.push(args),
    timers: {
      setTimeout(callback) { callbacks.push(callback); scheduled.add(callback); return callback; },
      clearTimeout(callback) { scheduled.delete(callback); }
    }
  });
  return { canvas, listeners, callbacks, scheduled, commits, calls, log,
    select: (...args) => centering.selectTerminal(...args), retireScope: () => { scope++; } };
}

test("terminal selection is immediate and delayed centering commits the same history operation", () => {
  const run = fixture();
  run.select("port", "a", "left", "top");
  assert.deepEqual(run.calls, [["port", "a", false, "left"]]);
  assert.equal(run.scheduled.size, 1);
  run.callbacks[0]();
  assert.deepEqual(run.calls[1], ["port", "a", true, "left", false]);
  assert.equal(run.commits[1].transactionId, run.commits[0].transactionId);
  assert.equal(run.commits[1].continuation, true);
  assert.equal(run.scheduled.size, 0);
});

test("double-click, a replaced gesture and a scope change keep a terminal from moving", () => {
  const run = fixture();
  run.select("port", "a", "left", "top");
  run.select("port", "a", "left", "top");
  run.callbacks[0]();
  assert.equal(run.scheduled.size, 1);
  run.listeners.get("dblclick")();
  run.callbacks[1]();
  assert.equal(run.scheduled.size, 0);
  run.select("port", "a", "left", "top");
  cancelCanvasGestures(run.canvas);
  run.callbacks[2]();
  run.select("port", "a", "left", "top");
  run.retireScope();
  run.callbacks[3]();
  assert.equal(run.calls.length, 4);
  assert.ok(run.calls.every(call => !call[2]));
  assert.deepEqual(run.log, []);
});

test("Compare centering failure reports the original exception and owning session once", () => {
  const original = new Error("cannot apply viewport");
  const run = fixture(original);
  run.select("port", "z", "right", "peer");
  run.callbacks[0]();
  run.callbacks[0]();
  assert.equal(run.log.length, 1);
  assert.deepEqual(run.log[0][3], {
    operation: "compare.selection.center", code: "compare.selection.center-failed",
    sessionId: "compare:right", side: "right", moduleName: "peer", error: original
  });
});
