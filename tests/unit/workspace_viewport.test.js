import assert from "node:assert/strict";
import test from "node:test";
import { prepareWorkspaceViewport } from "../../src/app/workspace_viewport.js";
import { createViewportFrame } from "../../src/foundation/viewport_frame.js";
import { createViewportProjection } from "../../src/foundation/viewport.js";
import { formatViewportTransform } from "../../src/foundation/viewport.js";

const rect = { width: 900, height: 600 };
const transform = { x: 40, y: -20, scale: 1.3 };
const workspace = { graph: { width: 2200, height: 1900 },
  scene: { bounds: { x: -5000, y: -2000, width: 3500, height: 2400 } } };
const point = { x: -1300, y: -900 };
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, `${a} != ${b}`);

function verifyMapping(beforeFrame, after) {
  const before = createViewportProjection(beforeFrame.viewportSize, beforeFrame.viewBox, transform);
  const next = createViewportProjection(rect, after.viewportFrame.viewBox, after.viewport);
  const expected = before.sceneToScreen(point.x, point.y), actual = next.sceneToScreen(point.x, point.y);
  close(actual.x, expected.x); close(actual.y, expected.y); close(next.scale, before.scale);
}

test("workspace bounds changes preserve mapping using the saved frame", () => {
  const viewportFrame = createViewportFrame({ x: -800, y: -500, width: 1600, height: 900 }, rect);
  const data = Object.freeze({ transform: Object.freeze(transform), viewportFrame: Object.freeze(viewportFrame) });
  const result = prepareWorkspaceViewport(data, workspace, rect);
  verifyMapping(viewportFrame, result);
  assert.deepEqual(result.viewportFrame.viewBox, workspace.scene.bounds);
});

test("legacy archives use the old zero-origin extent while explicit Fit uses the new Scene", () => {
  const legacyFrame = createViewportFrame({ x: 0, y: 0, width: workspace.graph.width, height: workspace.graph.height }, rect);
  verifyMapping(legacyFrame, prepareWorkspaceViewport({ transform, viewportFrame: undefined }, workspace, rect));
  const result = prepareWorkspaceViewport({ transform, viewportFrame: null }, workspace, rect);
  assert.equal(result.viewport, transform);
  assert.equal(prepareWorkspaceViewport({ transform, viewportFrame: null }, workspace, { width: 0, height: 600 }), null);
});

test("invalid explicit runtime frames reject rather than invoking legacy fallback", () => {
  assert.throws(() => prepareWorkspaceViewport({ transform, viewportFrame: { version: 99 } }, workspace, rect),
    { code: "viewport.frame-invalid" });
});

test("same-frame and Fit cameras are validated before any candidate can activate", () => {
  for (const viewportFrame of [null, createViewportFrame(workspace.scene.bounds, rect)]) {
    for (const patch of [{ x: NaN }, { scale: 0 }, { scale: Infinity }, { x: null }]) {
      assert.throws(() => prepareWorkspaceViewport({ transform: { ...transform, ...patch }, viewportFrame }, workspace, rect),
        { code: "viewport.frame-invalid" });
    }
  }
});

test("SVG serialization keeps valid tiny cameras and matches the unrounded Canvas projection", () => {
  for (const scale of [0.00064, 1e-7, 0.123456789]) {
    const camera = { x: -0.432198765, y: 10.123987654, scale };
    const markup = formatViewportTransform(camera);
    const [s, x, y] = /^scale\(([^)]+)\) translate\(([^ ]+) ([^)]+)\)$/.exec(markup).slice(1).map(Number);
    assert.equal(s, scale);
    const expected = createViewportProjection(rect, workspace.scene.bounds, camera);
    const actual = createViewportProjection(rect, workspace.scene.bounds, { x: x * s, y: y * s, scale: s });
    close(actual.scale, expected.scale);
    const a = actual.sceneToScreen(-1e6, 1e6), b = expected.sceneToScreen(-1e6, 1e6);
    close(a.x, b.x); close(a.y, b.y);
  }
});
