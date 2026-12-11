import assert from "node:assert/strict";
import test from "node:test";
import { prepareWorkspaceViewport } from "../../src/app/workspace_viewport.js";
import { createViewportFrame } from "../../src/foundation/viewport_frame.js";
import { createViewportProjection } from "../../src/foundation/viewport.js";
import { formatViewportTransform } from "../../src/foundation/viewport.js";
import { createNetlistScene } from "../../src/domains/netlist/netlist_scene.js";
import { computeBoundsWithRoutes, computeSafeLayoutExtent, computeWorldBoundsWithRoutes,
  translateLayoutGeometry } from "../../src/layout/nodeGeometry.js";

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

test("fractional legacy extents use the actual rounded SVG and Canvas viewBox", () => {
  // c2f6d47e's SVG plan and Canvas Host both used ceil before their minimum.
  // A raw 700.1x500.1 reference instead changes magnification by about 0.18%.
  for (const [width, height, expectedWidth, expectedHeight] of [
    [700.1, 500.1, 701, 501], [1000.25, 420.01, 1001, 421], [640.01, 900.33, 641, 901], [10.1, 12.1, 640, 420]
  ]) {
    for (const legacyMetadata of [false, true]) {
      const graph = legacyMetadata ? { ...workspace.graph, legacyViewportBounds: { width, height } } : { width, height };
      const candidate = { ...workspace, graph };
      const previous = createViewportFrame({ x: 0, y: 0, width: expectedWidth, height: expectedHeight }, rect);
      verifyMapping(previous, prepareWorkspaceViewport({ transform, viewportFrame: undefined }, candidate, rect));
      const signedFrame = createViewportFrame({ x: -40.25, y: -70.5, width, height }, rect);
      verifyMapping(signedFrame, prepareWorkspaceViewport({ transform, viewportFrame: signedFrame }, candidate, rect));
      assert.deepEqual(signedFrame.viewBox, { x: -40.25, y: -70.5, width, height });
    }
  }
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

test("legacy rebased cameras preserve an untouched component through signed Scene bounds", () => {
  for (const topPadding of [0, 160, 800]) for (const [x, y] of [[-1200, 30], [30, -2400], [-1200, -2400], [-24, -24]]) {
    const graph = { moduleName: "legacy_world", nodes: [
      { id: "moving", kind: "input", label: "a", x, y: y + topPadding, width: 40, height: 20, ports: [] },
      { id: "untouched", kind: "cell", gateKind: "buf", label: "u", x: 120, y: 240 + topPadding,
        width: 96, height: 64, ports: [] }
    ], edges: [] };
    const bounds = computeWorldBoundsWithRoutes(graph.nodes, graph.edges);
    const translation = { x: Math.max(0, -bounds.x), y: Math.max(0, -bounds.y) };
    const old = structuredClone(graph);
    translateLayoutGeometry(old.nodes, old.edges, [], translation);
    const oldExtent = computeSafeLayoutExtent(computeBoundsWithRoutes(old.nodes, old.edges), 48);
    Object.assign(graph, { bounds, width: bounds.width, height: bounds.height,
      legacyViewportTranslation: translation, legacyViewportBounds: { x: 0, y: 0, ...oldExtent } });
    const source = structuredClone(graph), scene = createNetlistScene(graph);
    const result = prepareWorkspaceViewport({ transform, viewportFrame: undefined }, { graph, scene }, rect);
    const before = createViewportProjection(rect, { x: 0, y: 0, width: Math.max(640, oldExtent.width),
      height: Math.max(420, oldExtent.height) }, transform);
    const after = createViewportProjection(rect, scene.bounds, result.viewport);
    const reference = { x: graph.nodes[1].x + 48, y: graph.nodes[1].y + 32 };
    const expected = before.sceneToScreen(reference.x + translation.x, reference.y + translation.y);
    const actual = after.sceneToScreen(reference.x, reference.y);
    close(actual.x, expected.x); close(actual.y, expected.y); close(after.scale, before.scale);
    assert.deepEqual(graph, source);
    for (const viewportFrame of [null, createViewportFrame(scene.bounds, rect)]) {
      const current = prepareWorkspaceViewport({ transform, viewportFrame }, { graph, scene }, rect);
      assert.deepEqual(current.viewport, transform, "current references never consume legacy rebase metadata");
    }
  }
});

test("invalid legacy translation fails with bounded frame diagnostics only for legacy cameras", () => {
  for (const translation of [null, [], { x: Infinity, y: 0 }, { x: 0, y: "0" }]) {
    const candidate = { ...workspace, graph: { ...workspace.graph, legacyViewportTranslation: translation } };
    assert.throws(() => prepareWorkspaceViewport({ transform, viewportFrame: undefined }, candidate, rect), error => {
      assert.equal(error.code, "viewport.frame-invalid");
      assert.equal(error.diagnostic.field, "legacyViewportTranslation"); assert.ok(error.stack);
      return true;
    });
    assert.doesNotThrow(() => prepareWorkspaceViewport({ transform, viewportFrame: null }, candidate, rect));
  }
  const candidate = { ...workspace, graph: { ...workspace.graph, legacyViewportTranslation: { x: 1e308, y: 0 } } };
  assert.throws(() => prepareWorkspaceViewport({ transform: { x: 1, y: 0, scale: 1e308 }, viewportFrame: undefined }, candidate, rect),
    { code: "viewport.frame-invalid" });
  for (const camera of [undefined, null, { x: null, y: 0, scale: 1 }, { x: "0", y: 0, scale: 1 }]) {
    assert.throws(() => prepareWorkspaceViewport({ transform: camera, viewportFrame: undefined },
      { ...workspace, graph: { ...workspace.graph, legacyViewportTranslation: { x: 0, y: 0 } } }, rect),
    { code: "viewport.frame-invalid" });
  }
});
