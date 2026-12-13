import assert from "node:assert/strict";
import test from "node:test";
import { countRouteConflicts } from "../../src/layout/orthogonalRouting.js";
import {
  computeBoundsWithRoutes,
  translateLayoutGeometry
} from "../../src/layout/nodeGeometry.js";
import {
  computeNodeCollectionBox,
  createNodeSpatialIndex,
  RouteSegmentIndex,
  SpatialHashIndex
} from "../../src/layout/spatialIndex.js";

test("node collection bounds are computed once for corridor queries", () => {
  const nodes = [
    { x: 20, y: 30, width: 40, height: 50 },
    { x: 100, y: 10, width: 20, height: 30 }
  ];

  assert.deepEqual(computeNodeCollectionBox(nodes, 8), {
    left: 12,
    right: 128,
    top: 2,
    bottom: 88
  });
  assert.deepEqual(computeNodeCollectionBox([], 8), {
    left: 0, right: 0, top: 0, bottom: 0
  });
});

test("routed bounds include negative outer lanes and translate the complete scene", () => {
  const nodes = [{ id: "n", x: 10, y: 20, width: 30, height: 20 }];
  const edges = [{ points: [{ x: 10, y: 30 }, { x: -14, y: 30 }], labelPoint: { x: -8, y: 24 } }];
  const routes = [{
    segments: [{ start: { x: -14, y: 30 }, end: { x: 10, y: 30 } }],
    junctions: [{ x: -14, y: 30 }]
  }];
  const bounds = computeBoundsWithRoutes(nodes, edges, routes);
  assert.equal(bounds.left, -14);
  assert.equal(bounds.width, 54);
  translateLayoutGeometry(nodes, edges, routes, { x: 14, y: 0 });
  assert.equal(computeBoundsWithRoutes(nodes, edges, routes).left, 0);
  assert.deepEqual(edges[0].points[1], { x: 0, y: 30 });
});

test("spatial hash returns only nearby items across positive and negative cells", () => {
  const index = new SpatialHashIndex(64);
  const left = { id: "left" };
  const right = { id: "right" };
  index.insert(left, { left: -140, right: -100, top: -20, bottom: 20 });
  index.insert(right, { left: 500, right: 540, top: 500, bottom: 540 });

  assert.deepEqual(
    index.query({ left: -120, right: -110, top: 0, bottom: 8 }),
    [left]
  );
  assert.deepEqual(index.query({ left: 0, right: 20, top: 0, bottom: 20 }), []);
});

test("spatial hash deduplicates items spanning multiple numeric buckets", () => {
  const index = new SpatialHashIndex(64);
  const wide = { id: "wide" };
  index.insert(wide, { left: -80, right: 140, top: -20, bottom: 90 });

  assert.deepEqual(
    index.query({ left: -100, right: 160, top: -40, bottom: 120 }),
    [wide]
  );
});

test("node index bounds candidate counts on large sparse layouts", () => {
  const nodes = Array.from({ length: 3000 }, (_, index) => ({
    id: `n${index}`,
    x: (index % 100) * 240,
    y: Math.floor(index / 100) * 120,
    width: 100,
    height: 60
  }));
  const index = createNodeSpatialIndex(nodes);
  const nearby = index.query({ left: 1000, right: 1100, top: 1000, bottom: 1060 });

  assert.ok(nearby.length < 10);
  assert.ok(nearby.length > 0);
});

test("node index uses orientation-specific segment queries", () => {
  const nodes = [
    { id: "near", x: 96, y: 1000, width: 40, height: 40 },
    { id: "far-x", x: 500, y: 1000, width: 40, height: 40 },
    { id: "far-y", x: 96, y: 5000, width: 40, height: 40 }
  ];
  const index = createNodeSpatialIndex(nodes);

  assert.deepEqual(
    index.queryVerticalSegment({ start: { x: 100, y: 900 }, end: { x: 100, y: 1100 } })
      .map((node) => node.id),
    ["near"]
  );
  assert.deepEqual(
    index.queryHorizontalSegment({ start: { x: 80, y: 1020 }, end: { x: 560, y: 1020 } })
      .map((node) => node.id),
    ["near", "far-x"]
  );
});

test("indexed route conflicts match array scanning after dynamic insertions", () => {
  const segments = [
    { start: { x: 100, y: 0 }, end: { x: 100, y: 200 }, net: "vertical" },
    { start: { x: 20, y: 80 }, end: { x: 180, y: 80 }, net: "horizontal" }
  ];
  const index = new RouteSegmentIndex();
  index.push(...segments);
  const candidate = [{ x: 0, y: 80 }, { x: 200, y: 80 }];

  assert.equal(
    countRouteConflicts(candidate, index, "candidate"),
    countRouteConflicts(candidate, segments, "candidate")
  );
  assert.equal(index.length, 2);
});

test("indexed route conflict counts stop at the requested maximum", () => {
  const index = new RouteSegmentIndex([
    { start: { x: 40, y: 0 }, end: { x: 40, y: 100 }, net: "a" },
    { start: { x: 60, y: 0 }, end: { x: 60, y: 100 }, net: "b" },
    { start: { x: 80, y: 0 }, end: { x: 80, y: 100 }, net: "c" }
  ]);
  const candidate = [{ x: 0, y: 50 }, { x: 100, y: 50 }];

  assert.equal(countRouteConflicts(candidate, index, "candidate", 2), 2);
  assert.equal(countRouteConflicts(candidate, index, "candidate"), 3);
});

test("vertical segment queries only return vertical lane candidates", () => {
  const vertical = { start: { x: 100, y: 0 }, end: { x: 100, y: 200 }, net: "vertical" };
  const horizontal = { start: { x: 20, y: 80 }, end: { x: 180, y: 80 }, net: "horizontal" };
  const index = new RouteSegmentIndex([vertical, horizontal]);

  assert.deepEqual(
    index.queryVerticalSegment({ start: { x: 100, y: 40 }, end: { x: 100, y: 120 } }),
    [vertical]
  );
});

test("horizontal segment queries only return horizontal lane candidates", () => {
  const vertical = { start: { x: 100, y: 0 }, end: { x: 100, y: 200 }, net: "vertical" };
  const horizontal = { start: { x: 20, y: 80 }, end: { x: 180, y: 80 }, net: "horizontal" };
  const index = new RouteSegmentIndex([vertical, horizontal]);

  assert.deepEqual(
    index.queryHorizontalSegment({ start: { x: 40, y: 80 }, end: { x: 120, y: 80 } }),
    [horizontal]
  );
});

test("directional negative-padding queries preserve ordered bucket endpoints across the origin", () => {
  const horizontal = { start: { x: -64, y: 0 }, end: { x: 64, y: 0 }, netGroupKey: "horizontal" };
  const vertical = { start: { x: 0, y: -64 }, end: { x: 0, y: 64 }, netGroupKey: "vertical" };
  const index = new RouteSegmentIndex([horizontal, vertical], 16);
  // -2 reverses the thin axis from bucket 0 to -1. It must remain an empty
  // directional traversal; sorting those endpoints changes the candidate set.
  assert.deepEqual(index.queryHorizontalSegment(horizontal, -2), []);
  assert.deepEqual(index.queryVerticalSegment(vertical, -2), []);
  assert.deepEqual(index.queryHorizontalForeignSegment(horizontal, -2, "foreign"), []);
  assert.deepEqual(index.queryVerticalForeignSegment(vertical, -2, "foreign"), []);
  // Generic box queries and count APIs intentionally normalize both sides.
  assert.deepEqual(index.queryBox({ left: -62, right: 62, top: 2, bottom: -2 }), [horizontal, vertical]);
  assert.equal(index.countHorizontalSegment(horizontal, -2, () => true, 1), 1);
  assert.equal(index.countVerticalSegment(vertical, -2, () => true, 1), 1);
  const node = { id: "node", x: -4, y: -4, width: 8, height: 8 };
  const nodes = createNodeSpatialIndex([node], 16);
  assert.deepEqual(nodes.queryHorizontalSegment(horizontal, -2), []);
  assert.deepEqual(nodes.queryVerticalSegment(vertical, -2), []);
  assert.deepEqual(nodes.query({ left: -62, right: 62, top: 2, bottom: -2 }), [node]);
});

test("negative padding within one bucket retains directional candidates rather than rejecting the whole box", () => {
  const horizontal = { start: { x: 4, y: 8 }, end: { x: 60, y: 8 }, netGroupKey: "horizontal" };
  const vertical = { start: { x: 8, y: 4 }, end: { x: 8, y: 60 }, netGroupKey: "vertical" };
  const index = new RouteSegmentIndex([horizontal, vertical], 16);
  assert.deepEqual(index.queryHorizontalSegment(horizontal, -2), [horizontal]);
  assert.deepEqual(index.queryVerticalSegment(vertical, -2), [vertical]);
  assert.deepEqual(index.queryHorizontalForeignSegment(horizontal, -2, "foreign"), [horizontal]);
  assert.deepEqual(index.queryVerticalForeignSegment(vertical, -2, "foreign"), [vertical]);
});

test("bounded counts retain query order, duplicate hits, owner removal and inclusive bounds", () => {
  const horizontal = { start: { x: -40, y: -3 }, end: { x: 13, y: -3 }, net: "h" };
  const vertical = { start: { x: 13, y: -3 }, end: { x: 13, y: 30 }, net: "v" };
  const removed = { ...horizontal, net: "removed" };
  const other = { start: { x: 12, y: -4 }, end: { x: 14, y: -2 }, net: "other" };
  const index = new RouteSegmentIndex([horizontal, removed, vertical, horizontal, other], 16);
  index.removeOwner("removed");
  for (const box of [
    { left: 13, right: 13, top: -3, bottom: -3 },
    { left: 40, right: -40, top: 16, bottom: -16 },
    { left: 13.01, right: 15, top: -4, bottom: -2 },
    { left: -1e12, right: 1e12, top: -1e12, bottom: 1e12 }
  ]) {
    const hits = index.queryBox(box);
    for (const maximum of [1, 2, Infinity]) {
      const visited = [], expected = [];
      let accepted = 0;
      for (const segment of hits) {
        expected.push(segment);
        if (segment !== vertical && ++accepted >= maximum) break;
      }
      assert.equal(index.countBox(box, segment => {
        visited.push(segment);
        return segment !== vertical;
      }, maximum), accepted);
      assert.deepEqual(visited, expected);
    }
  }
  // The axis bucket range is fixed, but a predicate can move the exact query.
  const live = { left: -40, right: 13, top: -3, bottom: -3 };
  assert.equal(index.countBox(live, () => {
    live.left = live.right = 14;
    return true;
  }), 2);
});

test("orientation-specific route counts short-circuit without visiting perpendicular segments", () => {
  const vertical = { start: { x: 100, y: 0 }, end: { x: 100, y: 200 }, net: "vertical" };
  const horizontal = { start: { x: 20, y: 80 }, end: { x: 180, y: 80 }, net: "horizontal" };
  const index = new RouteSegmentIndex([vertical, horizontal]);
  const visited = [];

  const count = index.countVerticalSegment(
    { start: { x: 100, y: 40 }, end: { x: 100, y: 120 } },
    0,
    (segment) => {
      visited.push(segment);
      return true;
    },
    1
  );

  assert.equal(count, 1);
  assert.deepEqual(visited, [vertical]);
});

test("route segment index deduplicates physical owner geometry and replaces owners", () => {
  const segment = {
    start: { x: 10, y: 10 },
    end: { x: 100, y: 10 },
    net: "n",
    netGroupKey: "src\\u0000n",
    physicalOwner: "src\\u0000n"
  };
  const index = new RouteSegmentIndex();
  index.pushUnique(segment, { ...segment });
  assert.equal(index.length, 1);
  index.replaceOwner("src\\u0000n", [{
    start: { x: 20, y: 20 },
    end: { x: 120, y: 20 },
    net: "n"
  }]);
  assert.equal(index.length, 1);
  assert.deepEqual(index.items[0].start, { x: 20, y: 20 });
  assert.equal(index.metrics.ownerReplacements, 1);
  assert.equal(index.metrics.ownerRemovals, 1);
  assert.equal(index.metrics.uniqueSegments, 1);
});

test("route segment index exposes bounded duplicate and compaction metrics", () => {
  const segment = {
    start: { x: 0, y: 0 }, end: { x: 40, y: 0 },
    netGroupKey: "src\\u0000n", physicalOwner: "src\\u0000n"
  };
  const index = new RouteSegmentIndex();
  index.pushUnique(segment, { ...segment });
  assert.equal(index.length, 1);
  assert.equal(index.metrics.duplicateInsertions, 1);
  assert.equal(index.compact(), 1);
  assert.equal(index.metrics.uniqueSegments, 1);
});

test("route segment owner removal tombstones buckets until bounded compaction", () => {
  const removed = {
    start: { x: 10, y: 10 }, end: { x: 100, y: 10 },
    netGroupKey: "owner-a", physicalOwner: "owner-a"
  };
  const kept = {
    start: { x: 10, y: 20 }, end: { x: 100, y: 20 },
    netGroupKey: "owner-b", physicalOwner: "owner-b"
  };
  const index = new RouteSegmentIndex([removed, kept]);
  index.removeOwner("owner-a");
  assert.equal(index.length, 1);
  assert.deepEqual([...index], [kept]);
  assert.deepEqual(index.queryBox({ left: 0, right: 120, top: 0, bottom: 30 }), [kept]);
  index.pushUnique(removed);
  assert.equal(index.length, 2);
  assert.equal(index.compact(), 2);
  assert.equal(index.metrics.uniqueSegments, 2);
});

test("a long-lived replacing owner bounds inactive bucket entries", () => {
  const index = new RouteSegmentIndex();
  for (let i = 0; i < 1000; i++) index.replaceOwner("a", [
    { start: { x: 0, y: i }, end: { x: 10, y: i } }
  ]);
  const records = [...index.horizontalBuckets.values()].reduce((total, bucket) => total + bucket.length, 0);
  assert.ok(records < 100);
  assert.equal(index.items.length, 1);
  assert.equal(index.metrics.ownerReplacements, 1000);
});
