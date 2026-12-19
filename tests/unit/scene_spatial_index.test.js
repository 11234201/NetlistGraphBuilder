import assert from "node:assert/strict";
import test from "node:test";
import { createDisplayScene } from "../../src/render/display_scene.js";
import { getWireLabelPaintBox } from "../../src/render/scene_bounds.js";
import {
  advanceViewportStamp, compileSceneSpatialGeometry, createSceneSpatialIndex, getSceneSpatialIndex,
  prepareAdjustedSceneSpatialIndex, restoreSceneSpatialIndex
} from "../../src/render/scene_spatial_index.js";

function build() {
  const scene = createDisplayScene({ bounds: { width: 1000, height: 1000 },
    nodes: [{ id: "inst", x: 240, y: 230, width: 60, height: 50,
      ports: [{ x: 256, y: 250, pinName: "A", terminalId: "A[1]", direction: "input" }],
      busTaps: [{ x: 260, y: 245, width: 2, height: 4, pinName: "B", netName: "bits[1]" }] },
    { id: "parent", x: 500, y: 300, width: 80, height: 50, portName: "D", portNet: "D[2]", portDirection: "output" }],
    wireItems: [{ id: "e", selectionNet: "bits", points: [{ x: 20, y: 250 }, { x: 400, y: 250 }, { x: 400, y: 750 }] },
    { id: "legacy", net: "diag", points: [{ x: 500, y: 20 }, { x: 800, y: 320 }] }]
  });
  return getSceneSpatialIndex(scene);
}

test("hit testing resolves taps, pins, ports, nodes, and wire segments in order", () => {
  const index = build();
  assert.deepEqual(index.hitTestPoint(261, 247), { kind: "bus-tap", nodeId: "inst", pinName: "B", netName: "bits[1]", signalSpan: undefined });
  assert.deepEqual(index.hitTestPoint(251, 250), { kind: "pin", nodeId: "inst", pinName: "A", terminalId: "A[1]", direction: "input", signalSpan: undefined });
  assert.deepEqual(index.hitTestPoint(270, 250), { kind: "node", nodeId: "inst" });
  assert.equal(index.hitTestPoint(530, 320).portNet, "D[2]");
  assert.equal(index.hitTestPoint(399, 500, 2).netName, "bits");
  assert.equal(index.hitTestPoint(400, 800, 2), null);
  assert.equal(index.hitTestPoint(650, 170, 1).netName, "diag");
  assert.equal(index.hitTestPoint(650, 176, 1), null);
});

test("viewport queries deduplicate cells, exactly cull diagonals, and bound long segments", () => {
  const index = build();
  assert.deepEqual(index.queryViewport({ width: 1000, height: 1000 }), { nodeIndexes: [0, 1], wireIndexes: [0, 1] });
  assert.deepEqual(index.queryViewport({ x: 620, y: 30, width: 10, height: 10 }), { nodeIndexes: [], wireIndexes: [] });
  assert.deepEqual(index.queryViewport({ left: 395, top: 740, right: 410, bottom: 755 }), { nodeIndexes: [], wireIndexes: [0] });
  const large = createDisplayScene({ bounds: { width: 1e10, height: 50 }, nodes: [],
    wireItems: [{ id: "long", net: "span", points: [{ x: -1e10, y: 20 }, { x: 1e10, y: 20 }] }] });
  const spatial = getSceneSpatialIndex(large);
  assert.equal(spatial, getSceneSpatialIndex(large));
  assert.equal(spatial.hitTestPoint(-1e9, 21, 2).netName, "span");
  assert.deepEqual(spatial.queryViewport({ width: 10, height: 50 }), { nodeIndexes: [], wireIndexes: [0] });
});

test("Adjust copies only affected tiles while moving nodes and replacing wire segments", () => {
  const bounds = { width: 2000, height: 900 };
  const moving = { id: "moving", x: 40, y: 170, width: 20, height: 30 };
  const fixed = { id: "fixed", x: 1200, y: 100, width: 36, height: 30,
    ports: [{ x: 1210, y: 110, pinName: "D", terminalId: "first", direction: "input" }] };
  const wire = (id, net, x1, y1, x2, y2) => ({ id, net, points: [{ x: x1, y: y1 }, { x: x2, y: y2 }] });
  const stableWire = wire("stable", "old-net", 1300, 300, 1380, 300);
  const before = createDisplayScene({ bounds, nodes: [fixed, moving],
    wireItems: [wire("removed", "routed", 50, 90, 150, 90), stableWire] });
  const originalIndex = getSceneSpatialIndex(before);
  const adjusted = createDisplayScene({ bounds, nodes: [
    { ...moving, x: 600, y: 465 }, { ...fixed, ports: [{ ...fixed.ports[0], terminalId: "second" }] }
  ], wireItems: [
    { ...stableWire, net: "new-net" },
    wire("split-x", "routed", 610, 400, 630, 400), wire("split-y", "routed", 630, 400, 630, 420)
  ] });
  const incremental = prepareAdjustedSceneSpatialIndex(before, adjusted);
  assert.equal(getSceneSpatialIndex(adjusted), incremental);
  assert.equal(incremental.updatedBucketCount, 2);
  const rebuilt = createSceneSpatialIndex(adjusted);
  for (const point of [[50, 180], [610, 480], [80, 90], [620, 400], [630, 412], [1210, 110], [1340, 300]]) {
    assert.deepEqual(incremental.hitTestPoint(...point, 4), rebuilt.hitTestPoint(...point, 4), String(point));
  }
  for (const rect of [bounds, { x: 32, y: 70, width: 140, height: 140 }, { x: 590, y: 390, width: 78, height: 110 }]) {
    assert.deepEqual(incremental.queryViewport(rect), rebuilt.queryViewport(rect));
  }
  assert.equal(incremental.hitTestPoint(1210, 110).terminalId, "second");
  assert.equal(incremental.hitTestPoint(1340, 300).netName, "new-net");
  assert.equal(originalIndex.hitTestPoint(1210, 110).terminalId, "first");
  assert.equal(originalIndex.hitTestPoint(1340, 300).netName, "old-net");
  assert.equal(originalIndex.hitTestPoint(50, 180).nodeId, "moving");
  assert.equal(originalIndex.hitTestPoint(610, 480), null);
  assert.equal(originalIndex.hitTestPoint(80, 90).wireId, "removed");
});

test("unchanged tiles keep current stacking order and can be patched across Adjust commits", () => {
  const bounds = { width: 2000, height: 1000 };
  const wire = (id, points) => ({ id, net: id, points });
  const common = [{ x: 100, y: 100 }, { x: 180, y: 100 }];
  const first = createDisplayScene({ bounds, nodes: [], wireItems: [wire("a", common), wire("b", common)] });
  const initial = getSceneSpatialIndex(first);
  const second = createDisplayScene({ bounds, nodes: [], wireItems: [wire("b", common), wire("a", common)] });
  const reordered = prepareAdjustedSceneSpatialIndex(first, second);
  assert.equal(reordered.updatedBucketCount, 0);
  assert.equal(reordered.hitTestPoint(140, 100).wireId, "a");
  assert.equal(initial.hitTestPoint(140, 100).wireId, "b");
  const third = createDisplayScene({ bounds, nodes: [], wireItems: [
    wire("a", [{ x: 0, y: 340 }, { x: 1300, y: 340 }]), wire("b", common)
  ] });
  const moved = prepareAdjustedSceneSpatialIndex(second, third);
  assert.equal(moved.updatedBucketCount, 2);
  assert.equal(moved.hitTestPoint(140, 100).wireId, "b");
  assert.equal(moved.hitTestPoint(1200, 340).wireId, "a");
  assert.equal(reordered.hitTestPoint(1200, 340), null);
  assert.deepEqual(moved.queryViewport({ x: 1100, y: 320, width: 100, height: 60 }), { nodeIndexes: [], wireIndexes: [0] });
});

test("Adjust falls back to fresh buckets when scene IDs cannot identify distinct render items", () => {
  const bounds = { width: 500, height: 500 };
  const nodes = [{ id: "same", x: 10, y: 10, width: 10, height: 10 }, { id: "same", x: 350, y: 350, width: 20, height: 20 }];
  const before = createDisplayScene({ bounds, nodes, wireItems: [] });
  getSceneSpatialIndex(before);
  const after = createDisplayScene({ bounds, nodes: nodes.toReversed(), wireItems: [] });
  const rebuilt = prepareAdjustedSceneSpatialIndex(before, after);
  assert.equal(rebuilt.updatedBucketCount, undefined);
  assert.deepEqual(rebuilt.queryViewport({ x: 340, y: 340, width: 48, height: 48 }), { nodeIndexes: [0], wireIndexes: [] });
});

test("bus common leads retain tap priority and declaration order over coincident wires", () => {
  const scene = createDisplayScene({ bounds: { width: 10000, height: 350 },
    nodes: [{ id: "join", x: 10, y: 50, width: 40, height: 25,
      busTaps: [
        { x: 28, y: 60, width: 22, height: 8, pinName: "common", netName: "bus", kind: "wire" },
        { x: 28, y: 60, width: 22, height: 8, pinName: "branch", netName: "bus[0]" }
      ] }],
    wireItems: [{ id: "coarse-wire", net: "behind", points: [{ x: 0, y: 64 }, { x: 10000, y: 64 }] }] });
  const index = getSceneSpatialIndex(scene);
  assert.deepEqual(index.hitTestPoint(38, 64, 1), { kind: "wire", nodeId: "join", pinName: "common", netName: "bus", signalSpan: undefined });
  assert.equal(index.hitTestPoint(100, 64, 1).netName, "behind");
});

test("Adjust accepts new pin slots beyond a packed scene's original stride", () => {
  const bounds = { width: 900, height: 400 };
  const left = { id: "left", x: -40, y: 50, width: 30, height: 20 };
  const right = { id: "right", x: 410, y: 30, width: 20, height: 30 };
  const scene = createDisplayScene({ bounds, nodes: [left, right], wireItems: [] });
  const before = getSceneSpatialIndex(scene);
  const next = createDisplayScene({ bounds, nodes: [right, { ...left, ports: [
    { x: -40, y: 50, pinName: "a" }, { x: -40, y: 60, pinName: "b" }, { x: -40, y: 70, pinName: "c" }
  ] }], wireItems: [] });
  const updated = prepareAdjustedSceneSpatialIndex(scene, next);
  assert.equal(updated.hitTestPoint(-40, 70).pinName, "c");
  assert.equal(updated.hitTestPoint(417, 40).nodeId, "right");
  assert.equal(before.hitTestPoint(-40, 70).kind, "node");
  assert.deepEqual(updated.queryViewport({ x: -45, y: 42, width: 35, height: 34 }), { nodeIndexes: [1], wireIndexes: [] });
  assert.deepEqual(updated.queryViewport({ x: 407, y: 30, width: 20, height: 31 }), { nodeIndexes: [0], wireIndexes: [] });
});

test("viewport stamps clear both kinds before reusing stamp one", () => {
  const marks = { stamp: 0xfffffffe, nodes: Uint32Array.of(1, 4), wires: Uint32Array.of(0, 1, 9) };
  assert.equal(advanceViewportStamp(marks), 0xffffffff);
  assert.equal(marks.nodes[0], 1);
  assert.equal(advanceViewportStamp(marks), 1);
  assert.deepEqual([...marks.nodes], [0, 0]);
  assert.deepEqual([...marks.wires], [0, 0, 0]);
  assert.equal(advanceViewportStamp(marks), 2);
});

test("wide viewports accept interior tiles but still clip the border and test hits exactly", () => {
  let reads = 0;
  const node = { get x() { reads++; return -20; }, y: 0, width: 40, height: 10, ports: [], busTaps: [] };
  const wire = { id: "middle", primaryEdgeId: "e",
    get points() { reads++; return [{ x: -80, y: 70 }, { x: 80, y: 70 }]; } };
  const scene = { nodes: [node], wireItems: [wire,
    { id: "outside", points: [{ x: 4090, y: 4150 }, { x: 4150, y: 4090 }] },
    { id: "corner", points: [{ x: 4090, y: 4102 }, { x: 4102, y: 4090 }] }
  ] };
  const index = createSceneSpatialIndex(scene);
  reads = 0;
  assert.deepEqual(index.queryViewport({ left: -4096, top: -4096, right: 4096, bottom: 4096 }),
    { nodeIndexes: [0], wireIndexes: [0, 2] });
  assert.equal(reads, 0);
  assert.equal(index.hitTestPoint(0, 70).wireId, "middle");
  assert.ok(reads > 0);
});

test("ordered viewport indexes keep sparse high bits, duplicate slots and previous results separate", () => {
  const nodes = [], wireItems = [];
  for (let i = 0; i < 129; i++) {
    const x = i === 128 || i < 64 ? 1000 - i * 8 : 10000;
    nodes.push({ x, y: 0, width: 1, height: 1, ports: [{ x, y: 0 }], busTaps: [] });
    wireItems.push({ points: [{ x, y: 0 }, { x, y: 1 }, { x, y: 2 }] });
  }
  const index = createSceneSpatialIndex({ nodes, wireItems });
  const first = index.queryViewport({ x: -4000, y: -4000, width: 8000, height: 8000 });
  const hits = [...Array.from({ length: 64 }, (_, i) => i), 128];
  assert.deepEqual(index.queryViewport({ x: 9999, y: 0, width: 2, height: 2 }).wireIndexes,
    Array.from({ length: 64 }, (_, i) => i + 64));
  assert.deepEqual(index.queryViewport({ x: 1000, y: 0, width: 1, height: 1 }).wireIndexes, [0]);
  assert.deepEqual(first, { nodeIndexes: hits, wireIndexes: hits });
});

test("nested and failed viewport queries leave deduplication and old results isolated", () => {
  let onRead;
  const scene = { nodes: [
    { get x() { onRead?.(); return 10; }, y: 0, width: 30, height: 10, ports: [], busTaps: [] },
    // This node is visited before the getter, its pin in another column after it.
    { x: -10, y: 0, width: 10, height: 10, ports: [{ x: 300, y: 0 }], busTaps: [] },
    { x: 500, y: 0, width: 10, height: 10, ports: [], busTaps: [] }
  ], wireItems: [] };
  const index = createSceneSpatialIndex(scene);
  const rect = { x: -50, y: -10, width: 370, height: 30 };
  const earlier = index.queryViewport(rect);
  onRead = () => {
    onRead = null;
    assert.deepEqual(index.queryViewport(rect).nodeIndexes, [0, 1]);
  };
  assert.deepEqual(index.queryViewport(rect).nodeIndexes, [0, 1]);
  assert.equal(onRead, null);
  const failure = new Error("geometry read failed");
  onRead = () => { throw failure; };
  assert.throws(() => index.queryViewport(rect), error => error === failure);
  onRead = null;
  assert.deepEqual(index.queryViewport({ width: 2, height: 2 }).nodeIndexes, [1]);
  assert.deepEqual(earlier.nodeIndexes, [0, 1]);
  assert.deepEqual(index.queryViewport(rect), earlier);
});

test("10k nodes and multisegment wires match exhaustive ordered viewport results after transfer", () => {
  let seed = 0x51a7;
  const random = limit => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed * limit / 2 ** 32);
  };
  const nodes = [], wireItems = [];
  for (let i = 0; i < 10000; i++) {
    const x = random(10000) - 5000, y = random(8000) - 4000;
    nodes.push({ id: "n" + i, x, y, width: 60, height: 20,
      ports: [{ x: x - 13, y, hitEnabled: i % 7 !== 0 }],
      busTaps: [{ x: x + 50, y: y + 10, width: 40, height: 9 }],
      paintBounds: i % 3 ? null : { x, y: y - 35, width: 60, height: 55 } });
    const end = x + random(2000) - 1000;
    wireItems.push({ id: "w" + i,
      points: [{ x, y }, { x: end, y }, { x: end, y: y + 80 }, { x: x + 500, y: y + 930 }],
      ...(i % 13 === 0 && { label: "branch", labelPoint: { x, y: y - 140 } }) });
  }
  const scene = { nodes, wireItems };
  restoreSceneSpatialIndex(scene, structuredClone(compileSceneSpatialGeometry(scene)));
  const index = getSceneSpatialIndex(scene);
  for (let i = 0; i < 40; i++) {
    const rect = { x: random(12000) - 6000, y: random(10000) - 5000, width: random(8000), height: random(6000) };
    const margin = random(30);
    assert.deepEqual(index.queryViewport(rect, margin), referenceViewport(scene, rect, margin), "viewport " + i);
  }
  assert.deepEqual(index.queryViewport({ width: -1, height: 0 }), { nodeIndexes: [], wireIndexes: [] });
});

function referenceViewport(scene, rect, margin) {
  const left = rect.x - margin, right = rect.x + rect.width + margin;
  const top = rect.y - margin, bottom = rect.y + rect.height + margin;
  const overlaps = ({ x, y, width, height }) =>
    x <= right && x + width >= left && y <= bottom && y + height >= top;
  function visibleSegment(a, b) {
    if (Math.max(a.x, b.x) < left || Math.min(a.x, b.x) > right ||
        Math.max(a.y, b.y) < top || Math.min(a.y, b.y) > bottom) return false;
    // Separating axis test independent of the index's parametric clipper.
    const side = (x, y) => (x - a.x) * (b.y - a.y) - (y - a.y) * (b.x - a.x);
    const signs = [side(left, top), side(left, bottom), side(right, top), side(right, bottom)];
    return Math.min(...signs) <= 0 && Math.max(...signs) >= 0;
  }
  const nodeIndexes = [], wireIndexes = [];
  scene.nodes.forEach((node, index) => {
    if (overlaps(node.paintBounds || node) || node.busTaps.some(overlaps) ||
        node.ports.some(p => p.hitEnabled !== false && overlaps({ x: p.x - 8, y: p.y - 8, width: 16, height: 16 }))) {
      nodeIndexes.push(index);
    }
  });
  scene.wireItems.forEach((wire, index) => {
    const box = getWireLabelPaintBox(wire);
    if ((box && box.left <= right && box.right >= left && box.bottom >= top && box.top <= bottom) ||
        wire.points.some((b, i, points) => i > 0 && visibleSegment(points[i - 1], b))) wireIndexes.push(index);
  });
  return { nodeIndexes, wireIndexes };
}
