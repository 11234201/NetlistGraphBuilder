import assert from "node:assert/strict";
import test from "node:test";
import { createDebugEditing } from "../../src/app/debug_editing.js";
import { createCanvasController } from "../../src/app/canvas_controller.js";
import { createCompareCanvasController } from "../../src/app/compare_canvas_controller.js";
import { createGoldenController } from "../../src/app/golden_controller.js";
import { createInspectorController } from "../../src/app/inspector_controller.js";
import { createLayoutCommands } from "../../src/app/remote_layout_commands.js";
import { createRemoteRenderCompletion } from "../../src/app/remote_render_completion.js";

test("Debug requires an explicit page opt-in and does not inherit saved editing state", () => {
  for (const search of [undefined, "", "?debug=0", "?debug=true", "?adjust=1", "?renderer=svg"]) {
    const debug = createDebugEditing(search);
    assert.equal(debug.enabled, false);
    assert.equal(debug.isActive(true), false);
    assert.throws(() => debug.requireEnabled(), { code: "DEBUG_REQUIRED" });
  }
  let bound = false, reads = 0;
  const debug = createDebugEditing(() => { assert.ok(bound); reads++; return "?startup=1&debug=1"; });
  bound = true;
  assert.equal(debug.enabled, true);
  assert.equal(debug.isActive(false), false);
  assert.equal(debug.isActive(true), true);
  assert.equal(reads, 1);
  assert.ok(Object.isFrozen(debug));
});

test("stale Inspector callbacks stop editing when Adjust is switched off", () => {
  const debug = createDebugEditing("?debug=1");
  let active = true, writes = 0;
  const handlers = debug.guardHandlers(() => active, { edit: () => ++writes });
  assert.equal(handlers.edit(), 1);
  active = false;
  handlers.edit();
  assert.equal(writes, 1);
});

test("disabled Debug blocks direct editor and drag entry points despite stale calibration state", async () => {
  const state = { calibrationMode: true }, services = {};
  const node = { id: "cell:u", ref: { instance: "u" } };
  const inspector = createInspectorController({ state, elements: {}, services });
  inspector.updateNodeSize(node.id, { width: 100, height: 60 });
  inspector.updateNodeProperty(node.id, "label", "edited");
  inspector.updateCellPinDirection(node, "A", "output");
  for (const side of [null, "left", "right"]) {
    // getNodeInstance is the only query needed to construct a handler; no writes are available.
    const editor = createInspectorController({ state, elements: {}, services: { getNodeInstance: () => "u" } });
    for (const operation of ["onSizeChange", "onResetSize", "onPropertyChange", "onResetProperties", "onPinDirectionChange", "onResetPinDirections"])
      editor.editNodeOverride(side, node, operation);
  }
  const canvas = createCanvasController({ state, elements: {}, services });
  canvas.startNodeDrag({}, node.id);
  await canvas.commitNodeDrag(node.id, { position: { x: 100, y: 200 } });
  const compare = createCompareCanvasController({ state, elements: {}, services });
  compare.startCompareNodeDrag({}, "left", node);
  await compare.renderAdjustedCompareSide("left", { nodeId: node.id, position: { x: 100, y: 200 } });
  const golden = createGoldenController({ state, elements: {}, services });
  assert.equal(golden.toggleCalibrationMode(), false);
  assert.equal(state.calibrationMode, true, "the capability check must not rewrite saved source state");
});

const adjustCommands = ["mode", "move", "size", "reset-size", "property", "reset-properties", "pin", "reset-pins"];
for (const side of [null, "left", "right"]) {
  test(`remote Adjust rejects every command before resolving or mutating ${side || "Single"}`, async () => {
    const view = { side, adjust: true }, execute = createLayoutCommands({});
    for (const command of adjustCommands) await assert.rejects(
      execute({ name: `adjust ${command}`, args: [], opts: {} }, view), { code: "DEBUG_REQUIRED" });
    assert.deepEqual(view, { side, adjust: true });
  });
}

test("Debug remote editing still requires Adjust and isolates Compare overrides and original failures", async () => {
  const debugEditing = createDebugEditing("?debug=1");
  const node = { id: "cell:u", kind: "cell", ref: { instance: "u", pins: [{ pin: "A" }] } };
  const views = Object.fromEntries(["left", "right"].map(side => [side, {
    side, adjust: false, graph: { nodes: [node] }, full: { nodes: [node], edges: [] },
    positions: new Map(), sizes: new Map(), overrides: { nodeProperties: {}, cellPinDirections: {} }
  }]));
  let failure;
  const execute = createLayoutCommands({ debugEditing, read: side => views[side], renderCompletion: createRemoteRenderCompletion(),
    actions: {
      toggleCalibrationMode() { Object.values(views).forEach(view => { view.adjust = !view.adjust; }); },
      runViewHistoryTransaction: (_metadata, run) => run(),
      getNodeInstance: () => "u",
      editNodeOverride(side, edited, operation, size) {
        assert.equal(operation, "onSizeChange");
        if (failure) throw failure;
        views[side].sizes.set(edited.id, size);
      }
    }
  });
  const run = (name, args) => execute({ name, args, opts: {} }, views.left);
  await assert.rejects(run("adjust size", [node.id, "100", "60"]), { code: "ADJUST_DISABLED" });
  assert.deepEqual(await run("adjust mode", ["on"]), { enabled: true });
  assert.deepEqual((await run("adjust size", [node.id, "100", "60"])).size, { width: 100, height: 60 });
  assert.equal(views.right.sizes.size, 0);
  failure = new Error("override failed", { cause: new Error("original cause") });
  await assert.rejects(run("adjust size", [node.id, "120", "80"]), error => error === failure);
  assert.deepEqual(views.left.sizes.get(node.id), { width: 100, height: 60 });
});

test("remote spacing retires --wire while retaining ordinary cell spacing", async () => {
  const view = { spacing: { cellSpacing: 8 } };
  const execute = createLayoutCommands({ read: () => view, renderCompletion: createRemoteRenderCompletion(),
    actions: { commitLayoutSpacing(key, value) { view.spacing[key] = value; } } });
  const run = opts => execute({ name: "layout spacing", args: [], opts }, view);
  await assert.rejects(run({ wire: "28", cell: "40" }), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(view.spacing, { cellSpacing: 8 });
  assert.deepEqual(await run({ cell: "30" }), { cell: 32 });
});
