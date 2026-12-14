import assert from "node:assert/strict";
import test from "node:test";
import { analysisBounds, analysisRange, analysisPageOf, analysisStatusText, analysisPagerTarget } from "../../src/ui/analysis_display.js";

test("locating uses only positioned members and preserves signed coordinates", () => {
  const nodes = new Map([["a", { x: -40, y: -2, width: 10, height: 10 }], ["b", { x: 10, y: -10, width: 10, height: 5 }]]);
  assert.deepEqual(analysisBounds(["a", "missing", "b"], nodes), { x: -40, y: -10, width: 60, height: 18 });
  assert.equal(analysisBounds(["missing"], nodes), null);
});

test("each analysis page bounds slicing and locating at its own display limit", () => {
  for (const size of [12, 20, 100]) {
    const items = Array.from({ length: size + 1 }, (_, id) => ({ id: String(id) }));
    assert.deepEqual(analysisRange(0, undefined, size), { page: 0, pages: 1, start: 0, end: 0 });
    assert.deepEqual(analysisRange(size + 1, 4, size), { page: 1, pages: 2, start: size, end: size + 1 });
    assert.equal(analysisRange(size, -1, size).page, 0);
    assert.equal(analysisPageOf(items, String(size), size), 1);
    assert.equal(analysisPageOf(items, "missing", size), -1);
  }
  assert.equal(new Set(["idle", "running", "cancelled", "error", "partial", "complete"].map(analysisStatusText)).size, 6);
});

test("pager focus stays in the same group when the preferred direction becomes disabled", () => {
  const buttons = [{ disabled: false }, { disabled: false }];
  assert.equal(analysisPagerTarget(buttons, 1), buttons[1]);
  buttons[1].disabled = true;
  assert.equal(analysisPagerTarget(buttons, 1), buttons[0]);
  assert.equal(analysisPagerTarget([], 1), undefined);
});
