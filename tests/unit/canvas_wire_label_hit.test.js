import assert from "node:assert/strict";
import test from "node:test";
import { createCanvasScenePainter } from "../../src/render/canvas/canvas_scene_painter.js";
import { createDisplayScene } from "../../src/render/display_scene.js";
import { createSceneSpatialIndex, getSceneSpatialIndex, prepareAdjustedSceneSpatialIndex } from "../../src/render/scene_spatial_index.js";
import { compileSchematicSceneData, createSchematicScene, restoreSchematicScene } from "../../src/render/svgRenderer.js";

const point = (x, y) => ({ x, y });
const graph = { nodes: [], edges: [{
  id: "wire", net: "net", selectionNet: "branch", routeSelectionNet: "route", primaryEdgeId: "branch-edge",
  label: "iiiiiii", labelPoint: point(-600, -300), labelHit: { net: "bus", edgeId: "bus-edge" },
  points: [point(0, 0), point(100, 0), point(100, 60)]
}] };
const options = { useWorldBounds: true, createNodePrimitive: () => {}, createDisplayNode: node => node };

function fixture(onWarning) {
  const theme = {
    read: (_, attributes) => ({ visible: true, font: "11px Arial", fill: "#111", fillOpacity: 1, opacity: 1,
      stroke: "none", align: { start: "left", middle: "center", end: "right" }[attributes["text-anchor"]] }),
    readOverview: () => ({}), clear() {}
  };
  const painter = createCanvasScenePainter(theme, { Path: class {}, onWarning });
  let measurements = 0;
  const context = {
    save() {}, restore() {}, fillText() {}, fill() {},
    measureText(text) {
      measurements++;
      assert.equal(text, "iiiiiii");
      assert.equal(this.font, "11px Arial");
      return { width: 20, fontBoundingBoxAscent: 9, fontBoundingBoxDescent: 2 };
    }
  };
  return { context, painter, get measurements() { return measurements; },
    testLabel: (wire, x, y) => painter.hitWireLabel(context, wire, x, y) };
}

test("Canvas measures only visible candidate labels and respects the SVG identity for local and Worker scenes", () => {
  for (const [labelAnchor, left] of [["start", -600], ["middle", -610], ["end", -620]]) {
    const source = { nodes: [], edges: [{ ...graph.edges[0], labelAnchor }] };
    const workerData = structuredClone(compileSchematicSceneData(source, options));
    for (const scene of [createSchematicScene(source, options), restoreSchematicScene(workerData, options.createNodePrimitive)]) {
      const display = scene.readDisplayScene();
      const wire = display.wireItems[0], index = getSceneSpatialIndex(display);
      const f = fixture();
      const hit = (x, y) => index.hitTestPoint(x, y, 4, f.testLabel);
      assert.equal(hit(left + 10, -305), null, "unpainted text cannot be selected");
      f.painter.drawWire(f.context, wire, "full");
      assert.equal(hit(30, 0).netName, "branch");
      assert.equal(hit(-550, -220), null, "inside paint extent but outside the label");
      assert.equal(f.measurements, 0);
      assert.equal(hit(left - 1, -305), null);
      assert.equal(hit(left + 21, -305), null);
      assert.equal(hit(left + 10, -310), null);
      assert.equal(hit(left + 10, -297), null);
      assert.deepEqual(hit(left + 10, -305), { kind: "wire", wireId: "wire", edgeId: "bus-edge", netName: "bus" });
      assert.equal(f.measurements, 5);
      assert.equal(index.hitTestPoint(left + 10, -305, 4), null, "segment-only probes ignore text");
      f.painter.drawWire(f.context, wire, "middle");
      assert.equal(hit(left + 10, -305), null);
      assert.equal(hit(30, 0).edgeId, "branch-edge");
    }
  }
});

test("Adjust keeps label-only changes, stacking, hidden text and node priority without reading lazy wire primitives", () => {
  const bounds = { width: 2500, height: 1000 };
  const wire = (id, x, showLabel = true) => ({ id, net: id, points: [point(0, 10), point(100, 10)],
    label: "long label", labelPoint: point(x, 100), showLabel,
    readPaintSpec() { throw new Error("Indexing must not request SVG wire primitives"); } });
  const original = createDisplayScene({ bounds, nodes: [], wireItems: [wire("a", 900), wire("b", 900)] });
  const initial = getSceneSpatialIndex(original);
  const label = wire => ({ kind: "wire", netName: wire.net });
  assert.equal(initial.hitTestPoint(905, 95, 1, label).netName, "b");
  const changed = createDisplayScene({ bounds, nodes: [{ id: "top", x: 1800, y: 80, width: 15, height: 32 }],
    wireItems: [wire("b", 900, false), wire("a", 1800)] });
  const next = prepareAdjustedSceneSpatialIndex(original, changed);
  assert.ok(next.updatedBucketCount > 0);
  for (const index of [next, createSceneSpatialIndex(changed)]) {
    assert.equal(index.hitTestPoint(905, 95, 1, label), null);
    assert.equal(index.hitTestPoint(1805, 95, 1, label).nodeId, "top");
    assert.equal(index.hitTestPoint(1835, 95, 1, label).netName, "a");
    assert.deepEqual(index.queryViewport({ x: 1830, y: 93, width: 5, height: 5 }).wireIndexes, [1]);
  }
  assert.equal(initial.hitTestPoint(905, 95, 1, label).netName, "b");
});

test("label measurement failure reports the original warning once without disabling the wire or a later retry", () => {
  const display = createSchematicScene(graph, options).readDisplayScene();
  const wire = display.wireItems[0], index = getSceneSpatialIndex(display);
  const warnings = [];
  const f = fixture((...args) => { warnings.push(args); throw new Error("warning sink failed"); });
  const failure = new Error("measurement failed", { cause: new Error("font unavailable") });
  const measure = f.context.measureText;
  f.context.measureText = () => { throw failure; };
  f.painter.drawWire(f.context, wire, "full");
  for (let i = 0; i < 2; i++) assert.equal(index.hitTestPoint(-595, -305, 2, f.testLabel), null);
  assert.deepEqual(warnings, [[failure, { primitiveType: "wire-label", itemId: "wire" }]]);
  assert.equal(index.hitTestPoint(10, 10, 1, f.testLabel), null);
  assert.equal(index.hitTestPoint(10, 0, 1, f.testLabel).netName, "branch");
  f.context.measureText = measure;
  assert.equal(index.hitTestPoint(-595, -305, 2, f.testLabel).netName, "bus");
});
