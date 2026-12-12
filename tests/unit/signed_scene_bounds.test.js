import assert from "node:assert/strict";
import test from "node:test";
import { createNetlistScene } from "../../src/domains/netlist/netlist_scene.js";
import { getNetlistNodePaintBounds } from "../../src/domains/netlist/netlist_paint_bounds.js";
import { getTimingBadgeLayout } from "../../src/domains/netlist/netlist_timing_badge.js";
import { createDisplayScene, getDisplayScene } from "../../src/render/display_scene.js";
import { createHierarchyGroupOverlay } from "../../src/render/hierarchy_group_overlay.js";
import { getScenePresentationBounds } from "../../src/render/scene_bounds.js";
import { createSchematicScene } from "../../src/render/svgRenderer.js";
import { createProgressiveSvgSceneRenderPlan, createSvgScene, renderSvgScene, svgElement } from "../../src/render/svg_scene_renderer.js";
import { createStandaloneSvg } from "../../src/render/svgExport.js";
import { createSceneSpatialIndex, getSceneSpatialIndex, prepareAdjustedSceneSpatialIndex } from "../../src/render/scene_spatial_index.js";

const contains = (outer, inner) => inner.x >= outer.x && inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;
const readBox = svg => /viewBox="([^"]+)"/.exec(svg)[1].split(/\s+/).map(Number);
const emptyScene = bounds => createSvgScene({ kind: "svg-scene.v1", bounds, edgeCount: 0, nodeCount: 0,
  readEdges: () => [], readNodes: () => [] });

test("Scene and DisplayScene share signed fractional bounds and one minimum-size policy", () => {
  const bounds = { x: -1800.25, y: -900.5, width: 1200.75, height: 600.125 };
  const scene = emptyScene(bounds);
  const display = createDisplayScene({ bounds, nodes: [], wireItems: [] });
  assert.deepEqual(scene.bounds, bounds);
  assert.deepEqual(display.bounds, bounds);
  assert.deepEqual(createProgressiveSvgSceneRenderPlan(scene).bounds, bounds);
  assert.deepEqual(readBox(renderSvgScene(scene)), Object.values(bounds));
  assert.deepEqual(emptyScene({ width: 10.1, height: 20.1 }).bounds, { x: 0, y: 0, width: 640, height: 420 });
  const small = { x: -10000, y: -20000, width: 20, height: 20 };
  assert.deepEqual(getScenePresentationBounds(small), { x: -10310, y: -20200, width: 640, height: 420 });
  assert.deepEqual(getScenePresentationBounds(getScenePresentationBounds(small)), getScenePresentationBounds(small));
});

test("signed scene validation rejects bad origins, spans and overflow before lazy readers run", () => {
  for (const patch of [{ x: NaN }, { y: null }, { width: -1 }, { x: 1e308, width: 1e308 }]) {
    const bounds = { x: 0, y: 0, width: 1000, height: 500, ...patch };
    let reads = 0;
    assert.throws(() => createSvgScene({ kind: "svg-scene.v1", bounds, edgeCount: 0, nodeCount: 0,
      readEdges: () => { reads++; return []; }, readNodes: () => { reads++; return []; } }), error => {
      assert.equal(error.code, "render.scene-bounds-invalid");
      assert.equal(error.diagnostic.reason, "invalid-rectangle");
      assert.ok(error.stack);
      assert.ok(JSON.stringify(error.diagnostic).length < 300);
      return true;
    });
    assert.equal(reads, 0);
    assert.throws(() => createDisplayScene({ bounds, nodes: [], wireItems: [] }), { code: "render.display-scene-invalid" });
  }
});

test("signed schematic envelopes do not construct lazy node descriptors or SVG primitives", () => {
  let descriptors = 0, symbols = 0;
  const node = { id: "n", x: -10000, y: -20000, width: 90, height: 28 };
  const graph = { width: 10000, height: 20000, nodes: [node], edges: [] };
  const scene = createSchematicScene(graph, { useWorldBounds: true,
    getNodePaintBounds: node => node,
    createNodePrimitive: () => { symbols++; return svgElement("g"); },
    createDisplayNode: node => { descriptors++; return node; } });
  assert.equal(symbols, 0); assert.equal(descriptors, 0);
  assert.ok(scene.bounds.x + scene.bounds.width < 0 && scene.bounds.y + scene.bounds.height < 0);
  assert.ok(contains(scene.bounds, node));
  createProgressiveSvgSceneRenderPlan(scene);
  assert.equal(symbols, 0); assert.equal(descriptors, 0);
  getDisplayScene(scene);
  assert.equal(descriptors, 1); assert.equal(symbols, 0);
});

test("Netlist envelope includes wide labels, displaced pins, bubbles and timing badges", () => {
  const node = { id: "cell:u", kind: "cell", gateKind: "and", label: "界".repeat(150), title: "AND",
    x: -2000, y: -1000, width: 120, height: 80, outputBubble: true,
    ports: [{ pin: "宽引脚名称", x: -80, y: 30, side: "left", direction: "input" },
      { pin: "Y", x: 190, y: 50, side: "right", direction: "output" }],
    timing: { badge: { label: "slack " + "9".repeat(180) }, badgePosition: "top-left" } };
  const bounds = getNetlistNodePaintBounds(node);
  assert.ok(contains(bounds, { x: -2083.1, y: -973.1, width: 6.2, height: 6.2 }));
  assert.ok(bounds.x + bounds.width >= node.x + 190 + 10.7);
  assert.deepEqual(bounds, getNetlistNodePaintBounds({ ...node, label: "u" }));
  const port = { ...node, kind: "input", ports: [], outputBubble: false, timing: null };
  assert.ok(getNetlistNodePaintBounds(port).x <= port.x + port.width / 2 - 150 * 11 / 2);
  const badge = getTimingBadgeLayout(node);
  assert.equal(badge.anchor, "start");
  assert.equal(badge.widths[0], node.width - 12);
  const line = { x: badge.x, y: badge.y - badge.fontSize, width: badge.widths[0], height: badge.fontSize + 3 };
  assert.ok(contains(node, line));
  assert.ok(contains(bounds, line));
  assert.deepEqual(bounds, getNetlistNodePaintBounds({ ...node, timing: null }));
  const graph = { nodes: [node], edges: [], width: 300, height: 200 };
  const scene = createNetlistScene(graph, { useWorldBounds: true, presentationPolicy: { gateSymbolMode: "rectangle" } });
  const svg = renderSvgScene(scene);
  assert.match(svg, /timing-badge-top-left[^>]*><tspan[^>]*textLength="108"/);
  assert.ok(svg.includes(node.timing.badge.label));
  assert.ok(contains(scene.bounds, bounds));
  assert.deepEqual(getDisplayScene(scene).bounds, scene.bounds);
});

test("translated all-negative content has equal Fit spans and matching negative hit geometry", () => {
  const source = { nodes: [{ id: "n", kind: "cell", label: "n", gateKind: "and", x: 30, y: 40, width: 120, height: 80 }],
    edges: [], width: 640, height: 420 };
  const shifted = { ...source, nodes: source.nodes.map(node => ({ ...node, x: node.x - 1000000, y: node.y - 1000000 })) };
  const original = createNetlistScene(source, { useWorldBounds: true });
  const negative = createNetlistScene(shifted, { useWorldBounds: true });
  assert.equal(negative.bounds.width, original.bounds.width);
  assert.equal(negative.bounds.height, original.bounds.height);
  assert.equal(negative.bounds.x, original.bounds.x - 1000000);
  assert.equal(negative.bounds.y, original.bounds.y - 1000000);
  assert.deepEqual(getSceneSpatialIndex(getDisplayScene(negative)).hitTestPoint(-999900, -999900), { kind: "node", nodeId: "n" });
});

test("hierarchy frame and its long title extend across the origin and join scene bounds", () => {
  const node = { id: "n", kind: "cell", label: "n", gateKind: "and", x: -12, y: -16, width: 120, height: 80,
    hierarchyPath: ["宽".repeat(180)] };
  const [frame] = createHierarchyGroupOverlay([node], [], "top");
  assert.equal(frame.children[0].attributes.x, -20);
  assert.equal(frame.children[0].attributes.y, -34);
  const scene = createNetlistScene({ nodes: [node], edges: [], width: 200, height: 100,
    view: { mode: "cross-hierarchy-path" }, hierarchyRootModuleName: "top" }, { useWorldBounds: true });
  const title = frame.children[2];
  assert.ok(scene.bounds.x <= -22 && scene.bounds.y <= -36);
  assert.ok(scene.bounds.x + scene.bounds.width >= title.attributes.x + title.children[0].value.length * 10);
});

test("wire paint envelope includes negative physical geometry and wide anchored labels", () => {
  const scene = createNetlistScene({ nodes: [], edges: [], width: 0, height: 0,
    wireRoutes: [{ id: "r", net: "x", label: "界".repeat(100), showLabel: true, labelAnchor: "end",
      labelPoint: { x: -500, y: -1000 }, junctions: [{ x: -900, y: -1100 }],
      segments: [{ start: { x: -900, y: -1100 }, end: { x: -500, y: -1100 } }] }] }, { useWorldBounds: true });
  assert.ok(scene.bounds.x <= -1603 && scene.bounds.y <= -1106);
  assert.ok(scene.bounds.x + scene.bounds.width < 0 && scene.bounds.y + scene.bounds.height < 0);
});

test("paint-only culling keeps outside labels visible without enlarging semantic hit targets", () => {
  const bounds = { x: -3000, y: -2000, width: 6000, height: 4000 };
  const nodes = [{ id: "n", x: -100, y: -100, width: 80, height: 60,
    paintBounds: { x: -1000, y: -120, width: 1000, height: 100 } }];
  const wireItems = [{ id: "w", points: [{ x: 100, y: 100 }, { x: 200, y: 100 }],
    paintBounds: { x: 90, y: 90, width: 1000, height: 30 } }];
  const first = createDisplayScene({ bounds, nodes, wireItems });
  const index = getSceneSpatialIndex(first);
  assert.deepEqual(index.queryViewport({ x: -900, y: -90, width: 10, height: 10 }), { nodeIndexes: [0], wireIndexes: [] });
  assert.equal(index.hitTestPoint(-895, -85), null);
  assert.deepEqual(index.queryViewport({ x: 900, y: 100, width: 10, height: 10 }), { nodeIndexes: [], wireIndexes: [0] });
  assert.equal(index.hitTestPoint(905, 105), null);
  assert.deepEqual(index.hitTestPoint(-50, -70), { kind: "node", nodeId: "n" });
  assert.equal(index.hitTestPoint(150, 100).kind, "wire");
  const second = createDisplayScene({ bounds,
    nodes: nodes.map(node => ({ ...node, paintBounds: { ...node.paintBounds, x: -100, width: 1000 } })),
    wireItems: wireItems.map(wire => ({ ...wire, paintBounds: { x: -900, y: 90, width: 1100, height: 30 } })) });
  const adjusted = prepareAdjustedSceneSpatialIndex(first, second);
  const rebuilt = createSceneSpatialIndex(second);
  for (const rect of [{ x: -900, y: -90, width: 10, height: 10 }, { x: 900, y: 100, width: 10, height: 10 },
    { x: 700, y: -100, width: 10, height: 10 }, { x: -800, y: 100, width: 10, height: 10 }]) {
    assert.deepEqual(adjusted.queryViewport(rect), rebuilt.queryViewport(rect));
  }
});

const path = { status: "complete", reasons: [], nodeIds: new Set(), edgeIds: new Set(),
  starts: [], ends: [], startCount: 0, endCount: 0 };

test("Show Path report extends signed fractional viewBox from its actual bottom without moving geometry", () => {
  const source = '<svg viewBox="-1500.25 -700.5 1000.75 600.125"><path d="M -1400 -650 L -900 -650"></path></svg>';
  const exported = createStandaloneSvg(source, path, "top");
  const bounds = readBox(exported);
  assert.equal(bounds[0], -1500.25); assert.equal(bounds[1], -700.5);
  assert.ok(bounds[2] >= 1000.75 && bounds[3] > 600.125);
  assert.match(exported, /x="-1484\.25" y="-81\.375"/);
  assert.ok(exported.includes('d="M -1400 -650 L -900 -650"'));
  assert.doesNotMatch(exported, /NaN|Infinity/);
  assert.doesNotThrow(() => createStandaloneSvg('<svg viewBox="-1e3,-2e3,6.4e2,4.2e2"></svg>', path));
  for (const invalid of ['0 0 NaN 420', '0 0 640 -1', '0 0 0 420', '0 0 0x100 420', '1e308 0 1e308 420']) {
    assert.throws(() => createStandaloneSvg(`<svg viewBox="${invalid}"></svg>`, path), { code: "svg.export-bounds-invalid" });
  }
});
