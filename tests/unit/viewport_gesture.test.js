import assert from "node:assert/strict";
import test from "node:test";
import { createViewportProjection } from "../../src/foundation/viewport.js";
import { synchronizeViewportGesture } from "../../src/foundation/viewport_gesture.js";
import { getBoundedZoomFactor, getContinuousSteppedZoom, zoomViewportAtPoint } from "../../src/foundation/viewport_zoom.js";

const sourceBounds = { x: -1800, y: -900, width: 1500, height: 600 };
const targetBounds = { x: -7000, y: 2500, width: 900, height: 2100 };
const sourceSize = { left: 80, top: 70, width: 900, height: 700 };
const targetSize = { left: 1050, top: 130, width: 550, height: 900 };
const previous = { x: 70, y: -80, scale: 1.4 };
const targetViewport = { x: -120, y: 30, scale: 2 };
const options = { previous, sourceBounds, sourceSize, targetViewport, targetBounds, targetSize };
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} != ${expected}`);

test("Compare pan synchronizes CSS pixels across independent signed frames", () => {
  const next = { ...previous, x: previous.x + 120, y: previous.y - 70 };
  const result = synchronizeViewportGesture({ ...options, next });
  const pixelDelta = (bounds, size, a, b) => {
    const before = createViewportProjection(size, bounds, a).sceneToScreen(-400, 60);
    const after = createViewportProjection(size, bounds, b).sceneToScreen(-400, 60);
    return { x: after.x - before.x, y: after.y - before.y };
  };
  const source = pixelDelta(sourceBounds, sourceSize, previous, result.source);
  const target = pixelDelta(targetBounds, targetSize, targetViewport, result.target);
  close(source.x, target.x); close(source.y, target.y);
  assert.notDeepEqual(result.source, result.target);
});

test("Compare zoom uses corresponding normalized container anchors and a common factor", () => {
  const location = { x: 0.23, y: 0.81 };
  const pointFor = (size, bounds) => createViewportProjection(size, bounds).screenToViewport(
    size.left + location.x * size.width, size.top + location.y * size.height);
  const next = zoomViewportAtPoint(previous, pointFor(sourceSize, sourceBounds), 1.12);
  const result = synchronizeViewportGesture({ ...options, next });
  close(result.source.scale / previous.scale, result.target.scale / targetViewport.scale);
  for (const [bounds, size, before, after] of [
    [sourceBounds, sourceSize, previous, result.source], [targetBounds, targetSize, targetViewport, result.target]
  ]) {
    const old = createViewportProjection(size, bounds, before);
    const anchor = { x: size.left + location.x * size.width, y: size.top + location.y * size.height };
    const world = old.screenToScene(anchor.x, anchor.y);
    const actual = createViewportProjection(size, bounds, after).sceneToScreen(world.x, world.y);
    close(actual.x, anchor.x); close(actual.y, anchor.y);
  }
});

test("either Compare pane reaching a zoom limit stops both panes in that direction", () => {
  const next = zoomViewportAtPoint(previous, { x: -100, y: -20 }, 0.8);
  const result = synchronizeViewportGesture({ ...options, targetViewport: { ...targetViewport, scale: 0.25 }, next });
  close(result.source.scale, previous.scale);
  close(result.target.scale, 0.25);
  const upper = synchronizeViewportGesture({ ...options, targetViewport: { ...targetViewport, scale: 100 },
    next: zoomViewportAtPoint(previous, { x: -100, y: -20 }, 1.12) });
  close(upper.source.scale, previous.scale);
  close(upper.target.scale, 100);
});

test("manual zoom outside the range remains monotonic and does not jump back after reframe", () => {
  assert.equal(getBoundedZoomFactor(0.001, 0.8, 0.25, 20), 1);
  assert.equal(getBoundedZoomFactor(0.001, 1.12, 0.25, 20), 1.12);
  assert.equal(getBoundedZoomFactor(100, 1.12, 0.25, 20), 1);
  assert.equal(getBoundedZoomFactor(100, 0.8, 0.25, 20), 0.8);
  const camera = { x: -1200, y: -500, scale: 0.001 };
  assert.equal(getContinuousSteppedZoom(camera, { x: -700, y: -200 }, 1, sourceBounds, sourceSize).scale, 0.001);
  const magnified = getContinuousSteppedZoom(camera, { x: -700, y: -200 }, -1, sourceBounds, sourceSize);
  close(magnified.scale / camera.scale, 1.12);
  for (const factor of [0, Infinity, NaN]) assert.throws(() => getBoundedZoomFactor(1, factor, 0.25, 20),
    { code: "viewport.zoom-invalid" });
});

test("large coalesced wheel bursts saturate and stopped zooms retain exact coordinates", () => {
  const point = { x: -700, y: -200 };
  assert.equal(getContinuousSteppedZoom(previous, point, 10000, sourceBounds, sourceSize).scale, 0.25);
  assert.ok(Number.isFinite(getContinuousSteppedZoom(previous, point, -10000, sourceBounds, sourceSize).scale));
  assert.deepEqual(zoomViewportAtPoint({ x: 1e15, y: -1e15, scale: 0.25 }, point, 1),
    { x: 1e15, y: -1e15, scale: 0.25 });
  assert.throws(() => synchronizeViewportGesture({ ...options, targetViewport: { ...targetViewport, x: -1e308 },
    next: zoomViewportAtPoint(previous, point, 2) }), { code: "viewport.zoom-invalid" });
});

test("an explicit normalized zoom anchor avoids inference loss near a limit", () => {
  const normalizedAnchor = { x: 0.23, y: 0.81 };
  const camera = { ...previous, x: -1e6, y: 1e6 };
  const projection = createViewportProjection(sourceSize, sourceBounds);
  const screen = { x: sourceSize.left + normalizedAnchor.x * sourceSize.width,
    y: sourceSize.top + normalizedAnchor.y * sourceSize.height };
  const point = projection.screenToViewport(screen.x, screen.y);
  const result = synchronizeViewportGesture({ ...options, previous: camera,
    next: zoomViewportAtPoint(camera, point, 1.00000000001), normalizedAnchor });
  const before = createViewportProjection(sourceSize, sourceBounds, camera);
  const world = before.screenToScene(screen.x, screen.y);
  const actual = createViewportProjection(sourceSize, sourceBounds, result.source).sceneToScreen(world.x, world.y);
  close(actual.x, screen.x); close(actual.y, screen.y);
});

test("Compare prevalidates SVG-representable outputs before returning either camera", () => {
  assert.throws(() => synchronizeViewportGesture({
    previous: { x: 0, y: 0, scale: 1 }, next: { x: 1, y: 0, scale: 1 },
    sourceBounds: { x: 0, y: 0, width: 1000, height: 1000 }, sourceSize: { width: 1000, height: 1000 },
    targetViewport: { x: 0, y: 0, scale: 1e-310 },
    targetBounds: { x: 0, y: 0, width: 1000, height: 1000 }, targetSize: { width: 1000, height: 1000 }
  }), { code: "viewport.frame-invalid" });
});
