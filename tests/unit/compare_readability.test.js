import assert from "node:assert/strict";
import test from "node:test";
import { compareSplitAdvice } from "../../src/ui/compare_readability.js";

test("Compare recommends a split only if it increases the smaller side's fit scale", () => {
  const pane = (width, height, canvasWidth = 500, canvasHeight = 600) =>
    ({ viewBox: { width, height }, viewportSize: { width: canvasWidth, height: canvasHeight } });
  const wide = pane(1000, 100);
  assert.deepEqual(compareSplitAdvice({ left: wide, right: wide }, "horizontal"), { split: "Top / Bottom", gain: 101 });
  assert.equal(compareSplitAdvice({ left: wide, right: pane(100, 800) }, "horizontal"), null);
  const tall = pane(200, 1200, 1007, 282);
  assert.equal(compareSplitAdvice({ left: tall, right: tall }, "vertical").split, "Left / Right");
  assert.equal(compareSplitAdvice({ left: wide }, "horizontal"), null);
});
