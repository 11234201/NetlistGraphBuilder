import test from "node:test";
import assert from "node:assert/strict";
import { createPortalGate } from "../../tools/research/aig_fast_layout/core_portals.mjs";
import { normalizeOptions } from "../../tools/research/aig_fast_layout/core_graph.mjs";

const point = (x, y) => ({ x, y });
function fixture(height = 20) {
  const nodes = [
    { index: 0, rank: 0, x: 10, y: 100, width: 2, dummy: false },
    { index: 1, rank: 1, x: 0, y: 50, width: 4, dummy: false },
    { index: 2, rank: 1, x: 10, y: 50, width: 2, dummy: true },
    { index: 3, rank: 1, x: 20, y: 50, width: 2, dummy: true },
    { index: 4, rank: 2, x: 10, y: 0, width: 2, dummy: false }
  ];
  return { nodes, layers: [[0], [1, 2, 3], [4]], rowHeights: [2, height, 2] };
}
const logical = { source: 0, target: 4, chain: [0, 2, 4] };
const freeze = value => {
  if (value && typeof value === "object") { Object.freeze(value); Object.values(value).forEach(freeze); }
  return value;
};

test("portal policies are explicit and the default remains the complete row slab", () => {
  assert.equal(normalizeOptions({}).portalPolicy, "row-slab");
  assert.equal(normalizeOptions({ portalPolicy: "rank-plane" }).portalPolicy, "rank-plane");
  for (const portalPolicy of ["center", "", null, false]) {
    assert.throws(() => normalizeOptions({ portalPolicy }), error => {
      assert.equal(error.code, "AIG_FAST_OPTIONS");
      assert.equal(error.diagnostic.portalPolicy, portalPolicy);
      assert.match(error.stack, /core_graph.mjs/);
      return true;
    });
  }
});

test("rank-plane permits slanted lines that retain center order while row-slab rejects row excursions", () => {
  const graph = freeze(fixture()), before = JSON.stringify(graph);
  const slab = createPortalGate(graph, normalizeOptions({}), () => {});
  const plane = createPortalGate(graph, normalizeOptions({ portalPolicy: "rank-plane" }), () => {});
  const start = point(-15, 100), end = point(35, 0);
  assert.equal(slab.acceptLine(logical, start, end), false);
  assert.equal(plane.acceptLine(logical, start, end), true);
  for (const gate of [slab, plane]) {
    assert.equal(gate.acceptLine(logical, point(5, 100), point(5, 0)), false);
    assert.equal(gate.acceptLine(logical, point(15, 100), point(15, 0)), false);
  }
  assert.equal(JSON.stringify(graph), before);
});

test("rank-plane checks quadratic center order but does not claim full-row containment", () => {
  const graph = fixture();
  const slab = createPortalGate(graph, normalizeOptions({}), () => {});
  const plane = createPortalGate(graph, normalizeOptions({ portalPolicy: "rank-plane" }), () => {});
  // x(.5)=10 is inside the original lane, whereas x(.4)=4.8 is outside it.
  const start = point(-20, 100), control = point(15, 50), end = point(30, 0);
  assert.equal(slab.acceptQuadratic(logical, start, control, end), false);
  assert.equal(plane.acceptQuadratic(logical, start, control, end), true);
  for (const gate of [slab, plane]) {
    assert.equal(gate.acceptQuadratic(logical, start, point(40, 50), end), false);
    assert.equal(gate.acceptQuadratic(logical, start, point(15, 101), end), false);
  }
  // A plane decision is unchanged by the height of occupied rows; this policy
  // deliberately relies on the independent whole-curve obstacle proof.
  const tall = createPortalGate(fixture(80), normalizeOptions({ portalPolicy: "rank-plane" }), () => {});
  assert.equal(tall.acceptQuadratic(logical, start, control, end), true);
});

test("portal lines retain the original lane across the complete row, not only its center", () => {
  const graph = freeze(fixture()), before = JSON.stringify(graph);
  const gate = createPortalGate(graph, {}, () => {});
  assert.equal(gate.acceptLine(logical, point(10, 100), point(10, 0)), true);
  // At y=50 this line is x=10, but at y=60 it leaves the left lane boundary.
  assert.equal(gate.acceptLine(logical, point(-15, 100), point(35, 0)), false);
  assert.equal(gate.acceptLine(logical, point(5, 100), point(5, 0)), false);
  assert.equal(gate.acceptLine(logical, point(14, 100), point(14, 0)), true);
  assert.equal(JSON.stringify(graph), before);
});

test("adjacent dummy portals have disjoint interiors, including shared-boundary rejection", () => {
  const gate = createPortalGate(fixture(), {}, () => {});
  const right = { ...logical, chain: [0, 3, 4] };
  assert.equal(gate.acceptLine(logical, point(14.9, 100), point(14.9, 0)), true);
  assert.equal(gate.acceptLine(right, point(14.9, 100), point(14.9, 0)), false);
  assert.equal(gate.acceptLine(logical, point(15.1, 100), point(15.1, 0)), false);
  assert.equal(gate.acceptLine(right, point(15.1, 100), point(15.1, 0)), true);
  for (const route of [logical, right]) assert.equal(gate.acceptLine(route, point(15, 100), point(15, 0)), false);
});

test("quadratic row extrema are checked even when both row endpoints pass", () => {
  const graph = fixture(); graph.nodes[3].width = 4; // right boundary is 14.5
  const gate = createPortalGate(graph, {}, () => {});
  // y(t)=100(1-t); x(.4)=x(.6)=14.4, but x(.5)=15 violates the lane.
  assert.equal(gate.acceptQuadratic(logical, point(0, 100), point(30, 50), point(0, 0)), false);
  assert.equal(gate.acceptQuadratic(logical, point(0, 100), point(28, 50), point(0, 0)), true);
});

test("nonlinear monotone y, flat endpoint tangents and zero-height rows are supported", () => {
  const gate = createPortalGate(fixture(), {}, () => {});
  for (const y of [0, 1, 50, 99, 100]) {
    assert.equal(gate.acceptQuadratic(logical, point(10, 100), point(10, y), point(10, 0)), true);
  }
  assert.equal(gate.acceptQuadratic(logical, point(10, 100), point(10, 101), point(10, 0)), false);
  assert.equal(gate.acceptQuadratic(logical, point(10, 100), point(10, -1), point(10, 0)), false);
  const zero = createPortalGate(fixture(0), {}, () => {});
  assert.equal(zero.acceptLine(logical, point(-15, 100), point(35, 0)), true);
  assert.equal(zero.acceptQuadratic(logical, point(0, 100), point(30, 50), point(0, 0)), false);
});

test("portal decisions follow translated geometry and reject missing or unproved chains", () => {
  const graph = fixture(), shifted = structuredClone(graph);
  for (const node of shifted.nodes) { node.x += 1000000; node.y += 2000000; }
  const gate = createPortalGate(graph, {}, () => {}), moved = createPortalGate(shifted, {}, () => {});
  const translate = p => point(p.x + 1000000, p.y + 2000000);
  for (const control of [point(10, 50), point(100, 50)]) {
    assert.equal(gate.acceptQuadratic(logical, point(10, 100), control, point(10, 0)),
      moved.acceptQuadratic(logical, translate(point(10, 100)), translate(control), translate(point(10, 0))));
  }
  for (const broken of [{ ...logical, chain: [0, 4] }, { ...logical, chain: [0, 99, 4] },
    { ...logical, chain: [0, 1, 4] }, { ...logical, source: 1 }]) {
    assert.equal(gate.acceptLine(broken, point(10, 100), point(10, 0)), false);
  }
  assert.equal(gate.acceptLine(logical, point(10, 55), point(10, 0)), false);
  assert.equal(gate.acceptLine(logical, point(NaN, 100), point(10, 0)), false);
  assert.equal(gate.acceptLine(logical, point(10, 0), point(10, 100)), false);
});

test("portal validation is bounded, charges route quotas and preserves original hard failures", () => {
  let globalWork = 0;
  const gate = createPortalGate(fixture(), {}, () => { globalWork++; });
  const initializationWork = globalWork;
  let routeWork = 0;
  assert.equal(gate.acceptQuadratic(logical, point(10, 100), point(10, 50), point(10, 0), () => { routeWork++; }), true);
  assert.ok(routeWork > 2 && routeWork < 100);
  assert.equal(globalWork, initializationWork, "The supplied route charger replaces the default charger");
  const original = new Error("hard work limit", { cause: new Error("owner") });
  assert.throws(() => gate.acceptQuadratic(logical, point(10, 100), point(10, 50), point(10, 0), () => { throw original; }),
    error => error === original && error.cause.message === "owner");
  assert.throws(() => createPortalGate(fixture(), {}, () => { throw original; }), error => error === original);
  const invalid = fixture(); invalid.layers[1] = [2, 1, 3];
  assert.throws(() => createPortalGate(invalid, {}, () => {}), error => {
    assert.equal(error.code, "AIG_FAST_PORTAL_GRAPH");
    assert.equal(error.diagnostic.rank, 1);
    assert.match(error.stack, /core_portals.mjs/);
    return true;
  });
});

const cubic = (start, first, second, end) => ({ start, first, second, end });
const linearCubic = (start, end) => cubic(start,
  point((2 * start.x + end.x) / 3, (2 * start.y + end.y) / 3),
  point((start.x + 2 * end.x) / 3, (start.y + 2 * end.y) / 3), end);
const acceptsCubic = (gate, curve, charge) => gate.acceptCubic(logical,
  curve.start, curve.first, curve.second, curve.end, charge);

test("cubic portal proof includes both internal extrema, beyond endpoint or center checks", () => {
  const graph = freeze(fixture(80));
  const slab = createPortalGate(graph, {}, () => {});
  const plane = createPortalGate(graph, { portalPolicy: "rank-plane" }, () => {});
  // y(t)=100(1-t). At the slab endpoints t=.1,.9, x=14.32,5.68;
  // at t=.5 x=10. Both pass, but extrema are about 15.77 and 4.23.
  const excursion = cubic(point(10, 100), point(30, 200 / 3), point(-10, 100 / 3), point(10, 0));
  assert.equal(acceptsCubic(slab, excursion), false);
  assert.equal(acceptsCubic(plane, excursion), true);
  // Controls lie outside the lane while the complete curve lies inside it.
  // A control-box-only test would incorrectly reject this valid cubic.
  const contained = cubic(point(10, 100), point(24, 200 / 3), point(-4, 100 / 3), point(10, 0));
  assert.equal(acceptsCubic(slab, contained), true);
  assert.equal(slab.acceptCubicPath(logical, [contained]), true);
});

test("cubic monotonicity permits flat endpoint tangents and rejects unproved reversals", () => {
  const gate = createPortalGate(fixture(), {}, () => {});
  for (const [firstY, secondY] of [[100, 100], [0, 0], [100, 0], [40, 60]]) {
    const curve = cubic(point(10, 100), point(10, firstY), point(10, secondY), point(10, 0));
    assert.equal(acceptsCubic(gate, curve), true);
    assert.equal(gate.acceptCubicPath(logical, [curve]), true);
  }
  for (const [firstY, secondY] of [[101, 50], [50, -1], [-20, 120]]) {
    assert.equal(acceptsCubic(gate, cubic(point(10, 100), point(10, firstY), point(10, secondY), point(10, 0))), false);
  }
  // y has a stationary interior point. This numerically ambiguous derivative
  // minimum is conservatively unproved; it must never bypass the gate.
  assert.equal(acceptsCubic(gate, cubic(point(10, 100), point(10, 0), point(10, 100), point(10, 0))), false);
});

test("partial cubic fits are local but complete paths require continuity and portal coverage", () => {
  const gate = createPortalGate(fixture(), {}, () => {});
  const top = linearCubic(point(10, 100), point(10, 50));
  const bottom = linearCubic(point(10, 50), point(10, 0));
  assert.equal(acceptsCubic(gate, top), true);
  assert.equal(acceptsCubic(gate, bottom), true);
  assert.equal(gate.acceptCubicPath(logical, [top, bottom]), true);
  assert.equal(gate.acceptCubicPath(logical, [top]), false);
  assert.equal(gate.acceptCubicPath(logical, [bottom]), false);
  assert.equal(gate.acceptCubicPath(logical, [top, linearCubic(point(11, 50), point(10, 0))]), false);
  assert.equal(gate.acceptCubicPath(logical, [top, linearCubic(point(10, 49), point(10, 0))]), false);
  assert.equal(gate.acceptCubicPath(logical, []), false);
  const outside = linearCubic(point(16, 70), point(16, 50));
  assert.equal(acceptsCubic(gate, outside), false, "Partially covered slabs still constrain the entire covered piece");
  const horizontal = linearCubic(point(10, 50), point(14, 50));
  assert.equal(acceptsCubic(gate, horizontal), true);
  assert.equal(gate.acceptCubicPath(logical, [top, horizontal, linearCubic(point(14, 50), point(10, 0))]), true);
  assert.equal(acceptsCubic(gate, linearCubic(point(10, 50), point(16, 50))), false);
});

test("cubic gate preserves strict neighboring lanes, translations and immutable inputs", () => {
  const graph = freeze(fixture()), snapshot = JSON.stringify(graph);
  const gate = createPortalGate(graph, {}, () => {}), right = { ...logical, chain: [0, 3, 4] };
  const boundary = linearCubic(point(15, 100), point(15, 0));
  assert.equal(gate.acceptCubicPath(logical, [boundary]), false);
  assert.equal(gate.acceptCubicPath(right, [boundary]), false);
  const moved = structuredClone(graph);
  for (const node of moved.nodes) { node.x += 1000000; node.y += 2000000; }
  const shiftedGate = createPortalGate(moved, {}, () => {});
  for (const x of [10, 14, 16]) {
    const curve = linearCubic(point(x, 100), point(x, 0));
    const shifted = Object.fromEntries(Object.entries(curve).map(([key, value]) => [key, point(value.x + 1000000, value.y + 2000000)]));
    assert.equal(gate.acceptCubicPath(logical, [curve]), shiftedGate.acceptCubicPath(logical, [shifted]));
  }
  assert.equal(gate.acceptCubicPath({ ...logical, chain: [0, 1, 4] }, [linearCubic(point(10, 100), point(10, 0))]), false);
  assert.equal(acceptsCubic(gate, cubic(point(10, 100), point(NaN, 70), point(10, 30), point(10, 0))), false);
  assert.equal(JSON.stringify(graph), snapshot);
});

test("cubic proofs use the supplied bounded charger and do not rescan a complete long chain", () => {
  let globalWork = 0;
  const count = 600, nodes = Array.from({ length: count }, (_, rank) => ({ index: rank, rank, x: 10,
    y: (count - rank) * 100, width: 2, dummy: rank > 0 && rank + 1 < count }));
  const graph = { nodes, layers: nodes.map(node => [node.index]), rowHeights: nodes.map(() => 2) };
  const edge = { source: 0, target: count - 1, chain: nodes.map(node => node.index) };
  const gate = createPortalGate(graph, {}, () => { globalWork++; });
  const constructionWork = globalWork;
  const middleY = nodes[300].y, curve = linearCubic(point(10, middleY + 20), point(10, middleY - 20));
  let firstWork = 0, repeatedWork = 0;
  assert.equal(gate.acceptCubic(edge, curve.start, curve.first, curve.second, curve.end, () => { firstWork++; }), true);
  assert.equal(gate.acceptCubic(edge, curve.start, curve.first, curve.second, curve.end, () => { repeatedWork++; }), true);
  assert.ok(firstWork >= count);
  assert.ok(repeatedWork < 110, "A partial fit must query only its covered portals after one chain validation");
  assert.equal(globalWork, constructionWork);
  const original = new Error("owner work exhausted", { cause: new Error("global cap") });
  let attempts = 0;
  assert.throws(() => gate.acceptCubic(edge, curve.start, curve.first, curve.second, curve.end,
    () => { if (++attempts === 4) throw original; }), error => error === original && error.cause.message === "global cap");
  assert.equal(gate.acceptCubic(edge, curve.start, curve.first, curve.second, curve.end, () => {}), true);
});
