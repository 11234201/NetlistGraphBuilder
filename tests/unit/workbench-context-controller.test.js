import assert from "node:assert/strict";
import test from "node:test";
import { createWorkbenchContextController } from "../../src/ui/workbench_context_controller.js";
import { readWorkbenchViewContext } from "../../src/app/workbench_view_context.js";
import { createCompareSideTiming } from "../../src/app/compare_side_timing.js";

function harness(context = {}, { onStatusFailure, headers } = {}) {
  const elements = new Map();
  const get = (id) => {
    if (!elements.has(id)) {
      const element = new EventTarget();
      Object.assign(element, { hidden: false, textContent: "", children: [], selectedOptions: [],
        contains: () => false, querySelector: () => null, classList: { contains: () => false },
        setAttribute(name, value) { this[name] = value; },
        removeAttribute(name) { delete this[name]; } });
      elements.set(id, element);
    }
    return elements.get(id);
  };
  const document = Object.assign(new EventTarget(), { getElementById: get, querySelectorAll: () => [],
    querySelector: selector => headers?.[selector.includes('"left"') ? "left" : "right"] });
  let notify, nextFrame;
  const windowTarget = {
    requestAnimationFrame(callback) { nextFrame = callback; return 1; }, cancelAnimationFrame() {},
    MutationObserver: class { constructor(callback) { notify = callback; } observe() {} disconnect() {} }
  };
  get("processLogList").hidden = true;
  get("diagnosticsList").textContent = "No diagnostics";
  const controller = createWorkbenchContextController({ document, windowTarget, readContext: () => context, closeLog() {}, onStatusFailure });
  return { get, controller, update() { notify(); nextFrame(); } };
}

test("Single source uses the active module file and follows the active domain without searching modules", () => {
  const state = { currentSourceLabel: "/remote/" + "long directory/".repeat(60) + "last<&>.v",
    compare: { active: false, graphs: {} }, currentModule: {}, get design() { assert.fail("unneeded module scan"); } };
  let domain = {};
  const { readContext } = readWorkbenchViewContext(state, { moduleHierarchyCurrent: {} }, { context: () => domain });
  assert.equal(readContext().sourceLabel, state.currentSourceLabel);
  state.currentSourceLabel = "other.v + 2 files";
  state.currentModule.sourceFile = "last<&>.v (2)";
  assert.equal(readContext().sourceLabel, "last<&>.v (2)");
  domain = { sourceLabel: "graph.blif" };
  assert.equal(readContext().sourceLabel, "graph.blif");
});

test("status snapshot copies the applied Compare sources, retains a selection and clears B on return to Single", () => {
  const context = { compareActive: true, sourceLabel: "common.v" };
  const headers = { left: { dataset: {} }, right: { dataset: {} } };
  let pinned = false;
  const { updateCompareSideStatus } = createCompareSideTiming({
    readCompare: () => ({}), elements: { compareMount: {
      querySelector: selector => headers[selector.includes('"left"') ? "left" : "right"] } },
    readSource: side => ({ pinned, scope: { designId: "chip", sourceRevision: side === "left" ? 1 : 4 } })
  });
  const { get, controller, update } = harness(context, { headers });
  const open = () => get("statusSourcesButton").dispatchEvent(new Event("click"));
  const dialog = get("statusSourcesDialog");
  dialog.showModal = () => { dialog.open = true; };
  const assign = () => {
    updateCompareSideStatus("left", { name: "a", sourceFile: "<x>.v" }, "ready");
    updateCompareSideStatus("right", { name: "a", sourceFile: "<x>.v (2)" }, "ready");
  };
  assign();
  get("statusBar").textContent = "Loaded <x>.v";
  update();
  assert.equal(get("statusBar").title, "Loaded <x>.v");
  open();
  assert.equal(get("statusSourceText").value, "<x>.v");
  assert.equal(get("statusSourceBText").value, "<x>.v (2)");
  get("statusBar").textContent = "Compare ready";
  update();
  assert.equal(get("statusResultText").value, "Loaded <x>.v");
  dialog.open = false;
  pinned = true;
  assign();
  open();
  assert.equal(get("statusSourceText").value, "chip · rev 1");
  assert.equal(get("statusSourceBText").value, "chip · rev 4");
  dialog.open = false;
  context.compareActive = false;
  open();
  assert.equal(get("statusResultText").value, "Compare ready");
  assert.equal(get("statusSourceText").value, "common.v");
  assert.equal(get("statusSourceB").hidden, true);
  assert.equal(get("statusSourceBText").value, "");
  controller.dispose();
  dialog.open = false;
  open();
  assert.equal(dialog.open, false);
});

test("unavailable status dialog retains the result and reports one original failure in the active domain", () => {
  const failures = [], error = new Error("dialog unavailable");
  const { get, controller } = harness({ documentId: "aig-1", documentRevision: 11, sourceRevision: 7 },
    { onStatusFailure: details => failures.push(details) });
  get("statusBar").textContent = "Saved";
  get("statusSourcesDialog").showModal = () => { throw error; };
  get("statusSourcesButton").dispatchEvent(new Event("click"));
  assert.equal(get("statusBar").textContent, "Saved");
  assert.deepEqual(failures, [{ error, operation: "workbench.status", code: "workbench.status-unavailable",
    documentId: "aig-1", documentRevision: 7, view: "single", outcome: "kept-status" }]);
  controller.dispose();
});

test("File offers only applied side reports in Compare and restores the Single export control", () => {
  const context = { compareActive: true };
  const { get, controller, update } = harness(context);
  const hint = get("compareSvgHint"), left = get("openLeftPathForSvg"), right = get("openRightPathForSvg");
  assert.equal(get("compareSvgGuide").hidden, false);
  assert.match(get("exportSvgButton").textContent, /Single only/);
  assert.match(hint.textContent, /Apply a Show Path query.*Export SVG/);
  assert.equal(left.textContent, "Show Path for A…");
  assert.equal(right.textContent, "Show Path for B…");
  context.rightPath = true;
  update();
  assert.equal(right.textContent, "Open B path report");
  assert.match(hint.textContent, /B report.*For A, apply/);
  context.leftPath = true;
  update();
  assert.match(hint.textContent, /either Show Path report/);
  assert.equal(left.textContent, "Open A path report");
  context.rightPath = false;
  update();
  assert.match(hint.textContent, /A report.*For B, apply/);
  context.compareActive = false;
  update();
  assert.equal(get("compareSvgGuide").hidden, true);
  assert.equal(get("exportSvgButton").textContent, "Export SVG");
  controller.dispose();
});

test("unavailable diagnostics preserve disclosure state while the shared log changes", () => {
  const { get, controller, update } = harness();
  const button = get("toggleDiagnosticsButton"), drawer = get("diagnosticsDrawer");
  drawer.hidden = true;
  button.dispatchEvent(new Event("click"));
  assert.equal(drawer.hidden, false);
  assert.equal(button["aria-expanded"], "true");

  // The active domain saves the Netlist disclosure, then hides its capability.
  button.hidden = true;
  drawer.hidden = true;
  get("processLogList").hidden = false;
  update();
  assert.equal(drawer.hidden, true);
  assert.equal(button["aria-expanded"], "true", "the disabled capability must retain its saved disclosure state");
  get("processLogList").hidden = true;
  update();
  button.hidden = false;
  drawer.hidden = false;
  assert.equal(button["aria-expanded"], "true");

  // Normal Netlist log/diagnostics mutual exclusion remains active.
  get("processLogList").hidden = false;
  update();
  assert.equal(drawer.hidden, true);
  assert.equal(button["aria-expanded"], "false");
  controller.dispose();
});
