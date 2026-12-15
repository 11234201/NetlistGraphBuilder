import assert from "node:assert/strict";
import test from "node:test";
import { selectLocalOrthogonalRoute } from "../../src/layout/localOrthogonalRouter.js";
import { iterateLocalRouteCandidates } from "../../src/layout/localRouteCandidates.js";
import { getTargetLaneInset } from "../../src/layout/orthogonalRouting.js";
import { routeCandidateIsUsable } from "../../src/layout/routeCandidateValidation.js";
import { ROUTE_SEARCH_LIMITS } from "../../src/layout/routeSearchPolicy.js";
import { createNodeSpatialIndex } from "../../src/layout/spatialIndex.js";

function connection(obstacles = [], gap = 480) {
  const source = { id: "s", x: 0, y: 0, width: 20, height: 20 };
  const target = { id: "t", x: 20 + gap, y: 80, width: 20, height: 20 };
  const nodes = [source, target, ...obstacles];
  return { source, target, start: { x: 20, y: 10 }, end: { x: target.x, y: 90 }, nodes,
    margin: 10, net: "signal", netGroupKey: "group", nodeIndex: createNodeSpatialIndex(nodes, 16) };
}

test("Adjust search alternates around the middle, then visits local Y lanes and symmetric outer pairs", () => {
  assert.equal(Object.isFrozen(ROUTE_SEARCH_LIMITS), true);
  assert.equal(ROUTE_SEARCH_LIMITS.localChannelAlternatives, 8);
  assert.equal(ROUTE_SEARCH_LIMITS.minimumOuterLaneAttempts, 8);
  const routes = [...iterateLocalRouteCandidates(connection())];
  assert.deepEqual(routes.map(route => route.kind), [
    ...Array(17).fill("channel"), ...Array(3).fill("local-detour"), ...Array(16).fill("outer-lane")
  ]);
  const pairs = Array.from({ length: 8 }, (_, i) => (i + 1) * 10);
  assert.deepEqual(routes.slice(0, 17).map(row => row.points[1].x),
    [260, ...pairs.flatMap(offset => [260 + offset, 260 - offset])]);
  assert.deepEqual(routes.slice(-16).map(row => row.points[2].y),
    pairs.flatMap(offset => [-offset, 100 + offset]));
});

test("routing skips blocked channels, stops at the first legal zero-crossing path and diagnoses exhaustion", () => {
  const obstacle = { id: "wall", x: 260, y: 45, width: 16, height: 10 };
  const context = connection([obstacle]);
  const [middle, right, left] = iterateLocalRouteCandidates(context);
  const usable = route => routeCandidateIsUsable(route.points, context, { allowNodePaddingBoundary: true });
  assert.deepEqual([middle, right, left].map(usable), [false, false, true]);
  const index = context.nodeIndex;
  let queries = 0;
  context.nodeIndex = { query(box) { queries++; return index.query(box); } };
  assert.deepEqual(selectLocalOrthogonalRoute(context), { ...left, status: "routed" });
  // Two paths reach the blocked second leg, the third uses all three legs.
  assert.equal(queries, 2 + 2 + 3);

  const trapped = connection([{ id: "block", x: 19, y: 9, width: 2, height: 2 }]);
  assert.deepEqual(selectLocalOrthogonalRoute(trapped), {
    status: "unroutable", kind: "unroutable", points: [], diagnostics: [{
      code: "local-route-unroutable", candidateCount: 36, sourceNodeId: "s", targetNodeId: "t", netGroupKey: "group"
    }]
  });
});

test("local detours retain every distinct obstacle lane independently of fixed channel samples", () => {
  const obstacles = Array.from({ length: 300 }, (_, i) => ({
    id: "wall-" + i, x: 180, width: 10, y: 200 + 20 * i, height: 2
  }));
  const paths = nodes => [...iterateLocalRouteCandidates(connection(nodes))].filter(row => row.kind === "local-detour");
  const ordered = paths(obstacles);
  assert.equal(ordered.length, 3 + 2 * obstacles.length);
  assert.deepEqual(paths(obstacles.toReversed()), ordered);
});

test("source and target detour insets agree for narrow, forward and reverse gaps, except for vertical targets", () => {
  for (const [gap, inset] of [[5, 2], [40, 10], [480, 24], [0, 12], [-100, 12]]) {
    const context = connection([], gap);
    const { start, end, target } = context;
    assert.equal(getTargetLaneInset(target, end, gap), inset);
    const detour = [...iterateLocalRouteCandidates(context)].find(({ kind, points }) =>
      kind === "local-detour" && points.length === 6);
    assert.equal(detour.points[1].x, start.x + inset);
    assert.equal(detour.points.at(-2).x, end.x - inset);
  }
  const { target } = connection();
  for (const y of [target.y, target.y + target.height]) {
    const vertical = { x: target.x + 10, y };
    assert.equal(getTargetLaneInset(target, vertical, -100), 16);
    assert.equal(getTargetLaneInset(target, vertical, 40), 16);
    assert.equal(getTargetLaneInset(target, vertical, 480), 24);
  }
});
