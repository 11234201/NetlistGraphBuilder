import assert from "node:assert/strict";
import test from "node:test";
import {
  createViewportProjection,
  getReframedViewportTransform,
  getResizedViewportTransform
} from "../../src/foundation/viewport.js";

const tolerance = 1e-8;
const camera = Object.freeze({ x: 21.5, y: -37.25, scale: 1.7 });
const viewport = Object.freeze({ left: 80, top: 45, width: 1200, height: 700 });

function close(actual, expected, message = "") {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message}: ${actual} != ${expected}`);
}

function samePoint(actual, expected) {
  close(actual.x, expected.x, "x");
  close(actual.y, expected.y, "y");
}

function center(rect) {
  return { x: (rect.left ?? 0) + rect.width / 2, y: (rect.top ?? 0) + rect.height / 2 };
}

test("signed meet projections round-trip across both letterbox axes without a privileged origin", () => {
  for (const viewBox of [
    { x: -1800.25, y: -700.5, width: 1600, height: 400 },
    { x: -1800.25, y: -1700.5, width: 300, height: 1400 },
    { x: -40, y: -30, width: 120, height: 200 },
    { x: 1e6, y: -1e6, width: 1200, height: 700 }
  ]) {
    const projection = createViewportProjection(viewport, viewBox, camera);
    for (let index = 0; index < 50; index += 1) {
      const screen = { x: viewport.left + index * 23.75, y: viewport.top + (index * 71.5) % viewport.height };
      const world = projection.screenToScene(screen.x, screen.y);
      samePoint(projection.sceneToScreen(world.x, world.y), screen);
    }
  }
});

test("changing signed bounds keeps every world point at the same screen position and magnification", () => {
  const previousViewBox = Object.freeze({ x: -500, y: -200, width: 800, height: 500 });
  const nextViewBox = Object.freeze({ x: -2300, y: -3400, width: 3100, height: 5200 });
  const options = Object.freeze({ transform: camera, previousViewBox, nextViewBox,
    previousViewport: viewport, nextViewport: viewport });
  const next = getReframedViewportTransform(options);
  const before = createViewportProjection(viewport, previousViewBox, camera);
  const after = createViewportProjection(viewport, nextViewBox, next);
  assert.notEqual(next.scale, camera.scale);
  close(after.scale, before.scale);
  for (const point of [{ x: 0, y: 0 }, { x: -240, y: -180 }, { x: -1000.5, y: 75.25 }, { x: 5000, y: -6400 }]) {
    samePoint(after.sceneToScreen(point.x, point.y), before.sceneToScreen(point.x, point.y));
  }
  assert.deepEqual(options.transform, camera);
});

test("all-negative frame changes preserve mapping without including world origin", () => {
  const previousViewBox = { x: -10000, y: -20000, width: 1000, height: 400 };
  const nextViewBox = { x: -10100, y: -20100, width: 1400, height: 900 };
  const next = getReframedViewportTransform({ transform: camera, previousViewBox, nextViewBox,
    previousViewport: viewport, nextViewport: viewport });
  const before = createViewportProjection(viewport, previousViewBox, camera);
  const after = createViewportProjection(viewport, nextViewBox, next);
  samePoint(after.sceneToScreen(-9500, -19800), before.sceneToScreen(-9500, -19800));
  close(after.scale, before.scale);
});

test("container resize keeps its center world point and CSS magnification with new bounds and client offsets", () => {
  const previousViewBox = { x: -700, y: -900, width: 1400, height: 400 };
  const nextViewBox = { x: -1800, y: -2400, width: 2500, height: 2200 };
  const nextViewport = { left: 260, top: 120, width: 750, height: 1100 };
  const before = createViewportProjection(viewport, previousViewBox, camera);
  const anchor = center(viewport);
  const world = before.screenToScene(anchor.x, anchor.y);
  const next = getReframedViewportTransform({ transform: camera, previousViewBox, nextViewBox,
    previousViewport: viewport, nextViewport });
  const after = createViewportProjection(nextViewport, nextViewBox, next);
  samePoint(after.sceneToScreen(world.x, world.y), center(nextViewport));
  close(after.scale, before.scale);
});

test("explicit client anchors preserve the selected world point at a different target screen point", () => {
  const previousViewBox = { x: -1500, y: -250, width: 800, height: 900 };
  const nextViewBox = { x: -5000, y: -4000, width: 3000, height: 500 };
  const nextViewport = { left: 360, top: 90, width: 600, height: 500 };
  const previousAnchor = { x: 270, y: 300 };
  const nextAnchor = { x: 710, y: 310 };
  const before = createViewportProjection(viewport, previousViewBox, camera);
  const world = before.screenToScene(previousAnchor.x, previousAnchor.y);
  const next = getReframedViewportTransform({ transform: camera, previousViewBox, nextViewBox,
    previousViewport: viewport, nextViewport, previousAnchor, nextAnchor });
  const after = createViewportProjection(nextViewport, nextViewBox, next);
  samePoint(after.sceneToScreen(world.x, world.y), nextAnchor);
  close(after.scale, before.scale);
});

test("twenty expansion and shrink cycles do not accumulate a visible camera drift", () => {
  const originalViewBox = { x: -500, y: -300, width: 1200, height: 900 };
  const expandedViewBox = { x: -9000, y: -17000, width: 11000, height: 29000 };
  let transform = camera;
  for (let index = 0; index < 20; index += 1) {
    transform = getReframedViewportTransform({ transform, previousViewBox: originalViewBox,
      nextViewBox: expandedViewBox, previousViewport: viewport, nextViewport: viewport });
    transform = getReframedViewportTransform({ transform, previousViewBox: expandedViewBox,
      nextViewBox: originalViewBox, previousViewport: viewport, nextViewport: viewport });
  }
  const before = createViewportProjection(viewport, originalViewBox, camera);
  const after = createViewportProjection(viewport, originalViewBox, transform);
  samePoint(after.sceneToScreen(-120.5, 65.25), before.sceneToScreen(-120.5, 65.25));
  close(after.scale, before.scale);
});

test("reframe retains valid scales outside the manual zoom range", () => {
  const previousViewBox = { x: 0, y: 0, width: 1e6, height: 1e6 };
  const nextViewBox = { x: -500, y: -600, width: 1000, height: 1000 };
  const rect = { width: 1000, height: 1000 };
  const transform = { x: 0, y: 0, scale: 1 };
  const next = getReframedViewportTransform({ transform, previousViewBox, nextViewBox,
    previousViewport: rect, nextViewport: rect });
  close(next.scale, 0.001);
  const before = createViewportProjection(rect, previousViewBox, transform);
  const after = createViewportProjection(rect, nextViewBox, next);
  close(after.scale, before.scale);
  samePoint(after.sceneToScreen(500000, 500000), before.sceneToScreen(500000, 500000));
});

test("legacy width-height viewBoxes default to zero origin and match existing center-resize math", () => {
  const viewBox = { width: 2000, height: 800 };
  const previousViewport = { width: 1000, height: 700 };
  const nextViewport = { width: 700, height: 1000 };
  const actual = getReframedViewportTransform({ transform: camera, previousViewBox: viewBox,
    nextViewBox: viewBox, previousViewport, nextViewport });
  const expected = getResizedViewportTransform(camera, viewBox, previousViewport, nextViewport);
  close(actual.x, expected.x);
  close(actual.y, expected.y);
  close(actual.scale, expected.scale);
});

test("invalid frames, cameras and anchors fail with bounded diagnostic data instead of fallback projection", () => {
  const valid = { transform: camera, previousViewBox: { x: -20, y: -10, width: 640, height: 420 },
    nextViewBox: { x: -500, y: -800, width: 1000, height: 1600 }, previousViewport: viewport, nextViewport: viewport };
  const cases = [
    { previousViewBox: null },
    ...[0, -1, NaN, Infinity, "640", null].map((width) => ({ previousViewBox: { ...valid.previousViewBox, width } })),
    { nextViewBox: { ...valid.nextViewBox, x: Infinity } },
    { nextViewBox: { ...valid.nextViewBox, y: null } },
    { nextViewBox: { x: 1e308, y: 0, width: 1e308, height: 10 } },
    { previousViewport: { width: 0, height: 700 } },
    { nextViewport: { ...viewport, left: NaN } },
    { nextViewport: { ...viewport, top: "45" } },
    ...[0, -1, Infinity, NaN, "1"].map((scale) => ({ transform: { ...camera, scale } })),
    { transform: { ...camera, x: null } },
    { previousAnchor: null },
    { nextAnchor: { x: 0, y: Infinity } }
  ];
  for (const patch of cases) {
    assert.throws(() => getReframedViewportTransform({ ...valid, ...patch }), (error) => {
      assert.equal(error.code, "viewport.frame-invalid");
      assert.ok(error.stack);
      assert.ok(JSON.stringify(error.diagnostic).length < 300);
      return true;
    });
  }
});

test("finite inputs that overflow or underflow during projection cannot produce a poisoned camera", () => {
  const valid = { transform: { x: 0, y: 0, scale: 1 },
    previousViewBox: { x: 0, y: 0, width: 1, height: 1 },
    nextViewBox: { x: 0, y: 0, width: 1, height: 1 },
    previousViewport: { width: 1000, height: 1000 }, nextViewport: { width: 1000, height: 1000 } };
  for (const patch of [
    { transform: { x: 0, y: 0, scale: Number.MAX_VALUE } },
    { nextViewport: { width: Number.MIN_VALUE, height: Number.MIN_VALUE },
      nextViewBox: { width: Number.MAX_VALUE, height: Number.MAX_VALUE } },
    { previousViewBox: { width: Number.MAX_VALUE, height: Number.MAX_VALUE },
      previousViewport: { width: 1, height: 1 }, transform: { x: 0, y: 0, scale: Number.MIN_VALUE } },
    { transform: { x: -1e308, y: 0, scale: Number.MIN_VALUE } }
  ]) {
    assert.throws(() => getReframedViewportTransform({ ...valid, ...patch }), { code: "viewport.frame-invalid" });
  }
});
