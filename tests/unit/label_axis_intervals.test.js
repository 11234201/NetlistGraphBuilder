import assert from "node:assert/strict";
import test from "node:test";
import { createStaticRouteSegmentIndex, RouteSegmentIndex, segmentBox } from "../../src/layout/spatialIndex.js";
import { placeWireLabels, placeWireLabelsIncremental } from "../../src/layout/wireLabelPlacement.js";

function line(start, end, cross, vertical = false) {
  const point = value => vertical ? { x: cross, y: value } : { x: value, y: cross };
  return { start: point(start), end: point(end) };
}

for (const vertical of [false, true]) {
  test(`static ${vertical ? "vertical" : "horizontal"} label queries prune disjoint spans in a single bucket`, () => {
    function measure(size) {
      // Shuffle by an odd stride over a power of two. Query gaps on the
      // same line so rejecting a whole row by its Y extent is insufficient.
      const position = i => (i - size / 2) * 32;
      const segments = Array.from({ length: size }, (_, i) => {
        const x = position((i * 73) % size);
        return line(x, x + 12, -9, vertical);
      });
      const index = createStaticRouteSegmentIndex(segments, { measure: true });
      const built = index.metrics;
      assert.equal(built.indexedRecords, size);
      assert.ok(built.builtNodes > 0 && built.builtNodes < size);
      assert.ok(built.buildComparisons > 0 && built.buildComparisons < 4 * size * Math.log2(size));
      for (let i = 0; i < size; i++) {
        const gap = position(i) + 20;
        assert.deepEqual(index.queryBox(segmentBox(line(gap, gap + 2, -9, vertical))), []);
      }
      const work = index.metrics;
      assert.equal(work.axisHits, 0);
      assert.equal(work.builtNodes, built.builtNodes);
      assert.equal(work.buildComparisons, built.buildComparisons);
      assert.ok(work.visitedNodes > 0 && work.examinedRecords > 0);
      assert.ok(work.visitedNodes + work.examinedRecords < size * 64);
      assert.deepEqual(index.queryBox(segmentBox(segments[3])), [segments[3]]);
      return work;
    }
    const n = measure(1024), twice = measure(2048);
    assert.ok(twice.examinedRecords < 3 * n.examinedRecords);
    assert.ok(twice.visitedNodes < 3 * n.visitedNodes);
    assert.ok(twice.indexedRecords + twice.builtNodes + twice.buildComparisons <
      3 * (n.indexedRecords + n.builtNodes + n.buildComparisons));
  });
}

test("static buckets retain ordered hits, duplicates, near-axis ties and unbounded wire spans", () => {
  const lines = Array.from({ length: 420 }, (_, i) => {
    const start = 250 - (i * 71) % 512;
    return line(start, start + (i % 5 === 0 ? -113 : 57), (i * 23) % 320 - 160, i % 2 === 0);
  });
  const trunk = line(-1e12, 1e12, -8);
  const near = { start: { x: 44, y: 128 }, end: { x: -72, y: 128 - 1e-9 } };
  const short = { start: { x: -4, y: 12 }, end: { x: -3.75, y: 12.25 } };
  const diagonal = { start: { x: -270, y: -240 }, end: { x: 300, y: 321 } };
  lines.push(trunk, near, short, diagonal, trunk, { start: near.end, end: near.start },
    line(1e12, -1e12, -8, true), line(0, 0, 0), diagonal);
  const saved = structuredClone(lines);
  for (const input of [lines, lines.toReversed()]) {
    const dynamic = new RouteSegmentIndex(input);
    const index = createStaticRouteSegmentIndex(input, { measure: true });
    assert.equal(index.metrics.indexedRecords, input.length - 2, "one entry per axis segment");
    const boxes = [segmentBox(trunk), segmentBox(near), segmentBox(short),
      { left: 1e12, right: -1e12, top: -1e12, bottom: 1e12 },
      { left: 1e12, right: 1e12, top: -8, bottom: -8 }];
    for (const segment of lines.slice(0, 80)) {
      for (const padding of [-2, 0, 1e-9, 128]) boxes.push(segmentBox(segment, padding));
    }
    for (const box of boxes) {
      const expected = dynamic.queryBox(box), actual = index.queryBox(box);
      assert.equal(actual.length, expected.length);
      for (let i = 0; i < expected.length; i++) assert.equal(actual[i], expected[i]);
    }
  }
  assert.deepEqual(lines, saved);
});

test("a label pass never reuses a bucket from a previous geometry or a dynamic owner", () => {
  const lines = Array.from({ length: 32 }, (_, i) =>
    ({ ...line(i * 32, i * 32 + 20, -40), netGroupKey: String(i) }));
  const box = segmentBox(lines[0]);
  const snapshot = createStaticRouteSegmentIndex(lines);
  const dynamic = new RouteSegmentIndex(lines);
  dynamic.replaceOwner("0", [line(0, 20, 200)]);
  assert.deepEqual(dynamic.queryBox(box), []);
  assert.deepEqual(snapshot.queryBox(box), [lines[0]]);
  lines[0] = { ...line(0, 20, 200), netGroupKey: "0" };
  assert.deepEqual(createStaticRouteSegmentIndex(lines).queryBox(box), []);
});

test("initial label placement matches the dynamic route index under reordered input and blocked labels", () => {
  const edges = [];
  for (let i = 0; i < 80; i++) {
    const x = (i - 40) * 152;
    edges.push({ id: `h${i}`, label: `n${i}`, points: [{ x, y: 96 }, { x: x + 120, y: 96 }] });
    if (i % 2 === 0) edges.push({ id: `v${i}`, label: "hidden", showLabel: false,
      points: [{ x: x + 60, y: 0 }, { x: x + 60, y: 192 }] });
  }
  const nodes = [{ id: "obstacle", x: 0, y: 0, width: 120, height: 192 }];
  const saved = structuredClone(edges);
  const expected = placeWireLabelsIncremental(edges, nodes, {
    previousEdges: edges, affectedEdgeIds: new Set(edges.map(edge => edge.id))
  });
  assert.ok(expected.some(edge => edge.showLabel));
  assert.ok(expected.some(edge => edge.labelPlacementHidden));
  assert.deepEqual(placeWireLabels(edges, nodes), expected);
  assert.deepEqual(placeWireLabels(edges.toReversed(), nodes), expected.toReversed());
  assert.deepEqual(edges, saved);
});

test("invalid label geometry keeps the shared index failure at construction and query", () => {
  const invalid = error => error instanceof RangeError && error.code === "geometry.spatial-index-invalid"
    && error.diagnostic.field === "bucket-range" && /spatialIndex\.js/.test(error.stack);
  const index = createStaticRouteSegmentIndex([]);
  for (const x of [NaN, Infinity, Number.MAX_SAFE_INTEGER * 256]) {
    assert.throws(() => placeWireLabels([{ id: "bad", showLabel: false,
      points: [{ x, y: 0 }, { x: 42, y: 0 }] }], []), invalid);
    assert.throws(() => index.queryBox({ left: x, right: 42, top: 0, bottom: 0 }), invalid);
  }
});
