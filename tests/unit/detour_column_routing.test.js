import assert from "node:assert/strict";
import test from "node:test";
import { selectLocalOrthogonalRoute } from "../../src/layout/localOrthogonalRouter.js";
import { RouteSegmentIndex } from "../../src/layout/spatialIndex.js";

class CountedReservations extends RouteSegmentIndex {
  queries = 0;
  lanes = [];

  countBox(...args) {
    this.queries++;
    return super.countBox(...args);
  }

  countHorizontalSegment(segment, ...args) {
    this.lanes.push(segment.start.y);
    return super.countHorizontalSegment(segment, ...args);
  }
}

function wire(x, y, u, v, netGroupKey = "foreign") {
  return { start: { x, y }, end: { x: u, y: v }, net: "bus", netGroupKey };
}

function fixture(reverse, { enclosed = true, shuffled = false } = {}) {
  const source = { id: "s", x: reverse ? 200 : 0, y: 40, width: 80, height: 40 };
  const target = { id: "t", x: reverse ? 0 : 200, y: 40, width: 80, height: 40 };
  const nodes = [source, target,
    { id: "block", x: 130, y: 40, width: 20, height: 40 },
    // Keep the entire set of local lanes within the node height range.
    { id: "distant", x: 900, y: -500, width: 30, height: 1100 }
  ];
  const column = reverse ? 292 : 104;
  const shared = wire(column - 4, 50, column + 4, 50, "own");
  const reservations = [shared, shared];
  if (enclosed) {
    // Enclose the source. Every legal detour crosses the boundary, forcing
    // a full search. The closest two lanes have exactly the same score.
    const [left, right] = reverse ? [163, 340] : [-40, 117];
    reservations.push(wire(left, -400, right, -400), wire(right, -400, right, 500),
      wire(right, 500, left, 500), wire(left, 500, left, -400));
  }
  for (let y = -24; y >= -288; y -= 24) reservations.push(wire(132, y, 148, y));
  return {
    source, target, start: { x: source.x + source.width, y: 60 }, end: { x: target.x, y: 60 },
    nodes: shuffled ? nodes.toReversed() : nodes,
    reservedSegments: new CountedReservations(shuffled ? reservations.toReversed() : reservations),
    net: "bus", netGroupKey: "own", margin: 16, reuseCandidateScores: true
  };
}

function compare(context, expectReuse = false) {
  const index = context.reservedSegments;
  index.queries = 0;
  index.lanes = [];
  const original = selectLocalOrthogonalRoute(context);
  const queries = index.queries;
  const lanes = index.lanes;
  index.queries = 0;
  index.lanes = [];
  const cached = selectLocalOrthogonalRoute({ ...context, reuseDetourColumns: true });
  assert.deepEqual(cached, original);
  assert.deepEqual(index.lanes, lanes);
  if (expectReuse) assert.ok(index.queries < queries, `expected fewer than ${queries} countBox queries`);
  return cached;
}

for (const reverse of [false, true]) {
  test(`detour columns reuse scores only within one ${reverse ? "reverse" : "forward"} search`, () => {
    const context = fixture(reverse);
    const first = compare(context, true);
    assert.equal(first.kind, "local-detour");
    assert.equal(first.points[2].y, 32);
    assert.deepEqual(compare(fixture(reverse, { shuffled: true }), true), first);

    // The same geometry was already present twice on our own physical net.
    // Another edge now reserves it on a different physical net of the same name.
    const x = first.points[1].x;
    const index = context.reservedSegments;
    const before = index.length;
    index.pushUnique(wire(x - 4, 50, x + 4, 50), wire(x + 4, 50, x - 4, 50));
    assert.equal(index.length, before + 1);
    const second = compare(context, true);
    assert.equal(second.kind, "local-detour");
    assert.equal(second.points[2].y, 88);
  });
}

test("the first legal zero-crossing detour still stops validation of later lanes", () => {
  const context = fixture(false, { enclosed: false });
  const result = compare(context);
  assert.equal(result.kind, "local-detour");
  assert.equal(result.points[2].y, 32);
  assert.deepEqual(context.reservedSegments.lanes.filter(y => y !== 60), [32]);
});

test("blocked detour columns preserve the original unroutable diagnostic without scoring", () => {
  const context = fixture(false);
  context.nodes.push({ id: "wall", x: 80, y: 50, width: 10, height: 20 });
  const result = compare(context);
  assert.equal(result.status, "unroutable");
  assert.equal(result.diagnostics[0].code, "local-route-unroutable");
  assert.ok(result.diagnostics[0].candidateCount > 0);
  assert.equal(context.reservedSegments.queries, 0);
});

test("generation and scoring must see the same reservations and physical net", () => {
  for (const field of ["net", "netGroupKey", "reservedSegments"]) {
    function run(reuseDetourColumns) {
      const context = fixture(false);
      const original = context[field];
      const changed = field === "reservedSegments" ? fixture(false).reservedSegments : "changed";
      let reads = 0;
      const result = selectLocalOrthogonalRoute({
        ...context, reuseDetourColumns, get [field]() { return reads++ ? changed : original; }
      });
      return { result, reads, queries: (field === "reservedSegments" ? changed : context.reservedSegments).queries };
    }
    const expected = run(false);
    assert.ok(expected.queries > 0);
    assert.deepEqual(run(true), expected);
  }
});
