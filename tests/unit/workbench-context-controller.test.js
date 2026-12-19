import assert from "node:assert/strict";
import test from "node:test";
import { createWorkbenchContextController } from "../../src/ui/workbench_context_controller.js";

function harness(context = {}) {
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
  const document = Object.assign(new EventTarget(), { getElementById: get, querySelectorAll: () => [] });
  let notify, nextFrame;
  const windowTarget = {
    requestAnimationFrame(callback) { nextFrame = callback; return 1; }, cancelAnimationFrame() {},
    MutationObserver: class { constructor(callback) { notify = callback; } observe() {} disconnect() {} }
  };
  get("processLogList").hidden = true;
  get("diagnosticsList").textContent = "No diagnostics";
  const controller = createWorkbenchContextController({ document, windowTarget, readContext: () => context, closeLog() {} });
  return { get, controller, update() { notify(); nextFrame(); } };
}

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
