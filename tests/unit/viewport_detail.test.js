import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { getViewportDetailLevel } from "../../src/foundation/viewport_detail.js";
import { getCanvasDetailLevel } from "../../src/render/canvas/canvas_scene_painter.js";

test("SVG and Canvas share the actual-magnification detail boundaries", () => {
  assert.equal(getCanvasDetailLevel, getViewportDetailLevel);
  for (const [scale, expected] of [[0.001, "overview"], [0.249999, "overview"], [0.25, "middle"],
    [0.45, "middle"], [0.649999, "middle"], [0.65, "full"], [2, "full"]]) {
    assert.equal(getViewportDetailLevel(scale), expected);
  }
});

test("SVG detail CSS hides the same secondary roles and reserves primary port labels", async () => {
  const css = await readFile(new URL("../../styles.css", import.meta.url), "utf8");
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(([, selectors, declarations]) =>
    selectors.split(",").map(selector => ({ selector: selector.trim(), declarations })));
  const hidden = selector => rules.some(rule => rule.selector === selector && /\bdisplay\s*:\s*none\s*;/.test(rule.declarations));
  assert.equal(hidden(".is-overview .gate-kind"), true);
  for (const selector of [".wire-label", ".pin-label", ".node-label:not(.port-label)", ".node-meta", ".timing-badge", ".bus-tap-label"]) {
    assert.equal(hidden(".is-low-detail " + selector), true, selector);
  }
  assert.equal(hidden(".is-low-detail .port-label"), false);
  assert.equal(hidden(".is-overview .port-label"), false);
  assert.ok(rules.some(rule => rule.selector === ".is-low-detail .port-label-with-badge" && /translateY\(6px\)/.test(rule.declarations)));
});
