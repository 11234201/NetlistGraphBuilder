import assert from "node:assert/strict";
import test from "node:test";
import { createLayoutSpacingController } from "../../src/ui/layout_spacing_controller.js";

const input = () => {
  const listeners = {};
  return { value: "", addEventListener: (type, handler) => { listeners[type] = handler; }, fire(type, value) { this.value = value; listeners[type]({ target: this }); } };
};

test("layout spacing controller binds both inputs and emits snapped commands", () => {
  const elements = {
    cellSpacingInput: input(), cellSpacingNumberInput: input(), cellSpacingValue: input()
  };
  const spacing = { cellSpacing: 40 };
  const commands = [];
  const controller = createLayoutSpacingController({
    elements,
    getSpacing: () => spacing,
    onCommit(key, value) { spacing[key] = value; commands.push([key, value]); }
  });
  elements.cellSpacingNumberInput.fire("change", "27");
  elements.cellSpacingInput.fire("input", "45");
  assert.deepEqual(commands, [["cellSpacing", 28], ["cellSpacing", 44]]);
  assert.equal(elements.cellSpacingNumberInput.value, "44");
  assert.equal(controller.commit("cellSpacing", ""), 44);
  assert.throws(() => controller.commit("wireLanePitch", "28"), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(spacing, { cellSpacing: 44 });
});
