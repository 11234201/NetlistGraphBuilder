import test from "node:test";
import assert from "node:assert/strict";
import { DetourColumnScores } from "../../src/layout/detour_column_scores.js";
import { countRouteConflicts } from "../../src/layout/orthogonalRouting.js";
import { RouteSegmentIndex } from "../../src/layout/spatialIndex.js";
import { queryReservedSegments } from "../../src/layout/routeLaneCandidates.js";
import { scoreRouteCandidate } from "../../src/layout/routeScoring.js";

const box = Object.freeze({ left: -12, right: 12, top: -50, bottom: 50 });
const point = (x, y) => Object.freeze({ x, y });
const wire = (x, y, u, v, netGroupKey = "other") =>
  Object.freeze({ start: point(x, y), end: point(u, v), net: "bus", netGroupKey });
const span = (x, y, v) => wire(x, y, x, v, "own");

function prepared(index) {
  const columns = new DetourColumnScores();
  const matches = queryReservedSegments(index, box, "bus", "own");
  columns.prepare(box, Object.freeze(matches), 0, 10);
  return columns;
}

test("all strict detour spans agree with ungrouped spatial queries, including repeated records", () => {
  const cross = wire(-10, 0, 21, 0);
  const records = [
    cross, cross, wire(21, 0, -10, 0, "own"), wire(0, -30, -10, -30),
    wire(-10, 12, 0, 12), wire(20, 17, -10, 17), wire(5, 6, 5, 6)
  ];
  for (const x of [0, 10]) {
    for (const offset of [-2, -1.999, -0.5, 0, 0.499, 0.5, 1.999, 2]) {
      records.push(wire(x + offset, -60, x + offset, -20),
        wire(x + offset, 20, x + offset, 60), wire(x + offset, 13, x + offset, 13.25));
    }
  }
  for (const group of [records, records.toReversed()]) {
    const index = new RouteSegmentIndex(group, 16);
    const columns = prepared(index);
    for (const x of [0, 10]) {
      assert.equal(columns.count(span(x, 0, 10)), undefined);
      assert.equal(columns.count(span(x, -1, 1)), 2);
      const ys = [-48, -30, -20, -1, -0.5, 0, 0.5, 1, 12, 13, 13.25, 17, 20, 48];
      for (const low of ys) for (const high of ys) {
        const segment = span(x, low, high);
        const expected = countRouteConflicts([segment.start, segment.end], index, "bus", Infinity, "own");
        assert.equal(columns.count(segment), Math.abs(low - high) < 0.5 ? undefined : expected);
      }
    }
    for (const segment of [span(0, -48.001, 48), span(10, -48, 48.001), span(5, -1, 1),
      wire(0, 0, 0.001, 2), wire(0, 5, 10, 5)]) {
      assert.equal(columns.count(segment), undefined);
    }
    assert.deepEqual([...index], group);
  }
});

test("non-axis reservations or coordinate accessors keep exact queries and original failures", () => {
  const diagonal = wire(-2, 1, 3, 1.01);
  const index = new RouteSegmentIndex([diagonal]);
  const columns = prepared(index);
  const segment = span(0, 0, 10);
  for (let i = 0; i < 3; i++) assert.equal(columns.count(segment), undefined);
  assert.equal(countRouteConflicts([segment.start, segment.end], index, "bus", Infinity, "own", columns), 1);

  const error = new Error("coordinate", { cause: new Error("access") });
  const changing = { start: { get x() { throw error; }, y: 1 }, end: point(2, 1), net: "foreign" };
  columns.prepare(box, [changing], 0, 10);
  for (let i = 0; i < 3; i++) assert.equal(columns.count(segment), undefined);
  assert.throws(() => countRouteConflicts([segment.start, segment.end], [changing], "bus", Infinity, "own", columns),
    value => value === error);
});

test("finite cutoffs and other kinds never consult the detour columns", () => {
  const cross = wire(-5, 1, 5, 1);
  const context = {
    net: "bus", netGroupKey: "own", reservedSegments: new RouteSegmentIndex([cross, cross]),
    detourColumns: { count() { assert.fail("not a complete detour score"); } }
  };
  const points = [point(0, 0), point(0, 2)];
  for (const kind of ["channel", "direct", "outer-lane"]) {
    assert.equal(scoreRouteCandidate({ kind, points }, context).crossings, 2);
  }
  const candidate = { kind: "local-detour", points };
  assert.equal(scoreRouteCandidate(candidate, { ...context, maximumCrossings: 1 }).crossings, 1);
});
