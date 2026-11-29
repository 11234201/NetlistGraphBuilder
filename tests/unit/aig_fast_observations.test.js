import test from "node:test";
import assert from "node:assert/strict";
import { experimentObservations } from "../../tools/research/aig_fast_layout/observations.mjs";

test("bounded research outcomes export scoped warnings without masquerading as errors or quality acceptance", () => {
  const incomplete = { incomplete: true, incompleteReasons: ["candidate-budget"], work: { candidateChecks: 11 } };
  const record = { stats: { searchTruncated: true, searchTruncatedReason: "maxOrderingWork",
    orderingSearchWork: 9, orderingSearchWorkLimit: 8, smoothSearchTruncated: true,
    smoothSearchWork: 6, smoothSearchWorkLimit: 5, smoothRouteBudgetFallback: 2 },
    quality: incomplete, baseline: { quality: incomplete } };
  const original = structuredClone(record);
  const rows = experimentObservations(record, { id: "first", viewStyle: "abc" }).split("\n").map(JSON.parse);
  assert.equal(rows.length, 4);
  assert.ok(rows.every(row => row.level === "warning" && row.details.caseId === "first" && row.details.viewStyle === "abc"));
  const smooth = rows.find(row => row.details.operation === "aig-fast-layout-smoothing");
  assert.equal(smooth.details.code, "AIG_SMOOTHING_SEARCH_TRUNCATED");
  assert.equal(smooth.details.smoothSearchWork, 6);
  assert.equal(smooth.details.limit, 5);
  assert.equal(smooth.details.routeBudgetFallbacks, 2);
  assert.equal(smooth.details.error, undefined, "No original operation exception exists for a safe search fallback");
  assert.deepEqual(rows.slice(2).map(row => row.details.provider), ["candidate", "graphviz"]);
  assert.deepEqual(record, original);
  assert.equal(experimentObservations({ stats: { smoothRouteBudgetFallback: 2 } }, { id: "second", viewStyle: "standard" }), "");
  assert.equal(experimentObservations({ status: "cancelled" }, { id: "third", viewStyle: "abc" }), "");
  const taut = JSON.parse(experimentObservations({ stats: { tautSearchTruncated: true,
    tautSearchWork: 10, tautSearchWorkLimit: 9, tautRouteBudgetFallback: 3 } }, { id: "fourth", viewStyle: "standard" }));
  assert.equal(taut.level, "warning");
  assert.equal(taut.details.operation, "aig-fast-layout-taut-routing");
  assert.equal(taut.details.code, "AIG_TAUT_SEARCH_TRUNCATED");
  assert.equal(taut.details.caseId, "fourth");
  assert.equal(taut.details.viewStyle, "standard");
  assert.equal(taut.details.tautSearchWork, 10);
  assert.equal(taut.details.limit, 9);
  assert.equal(taut.details.routeBudgetFallbacks, 3);
});

test("network-simplex soft quota exports a scoped feasible-result warning", () => {
  const stats = { coordinateNsTruncated: true, coordinateNsTruncationReason: "maxSearchWork",
    coordinateNsPivots: 37, coordinateNsPivotLimit: 50, coordinateNsSearchWorkLimit: 1000,
    coordinateNsStats: { searchWork: 1001 } };
  const before = structuredClone(stats);
  const row = JSON.parse(experimentObservations({ stats }, { id: "adder", viewStyle: "abc" }));
  assert.equal(row.level, "warning");
  assert.equal(row.details.operation, "aig-fast-layout-coordinates");
  assert.equal(row.details.code, "AIG_COORDINATE_SEARCH_TRUNCATED");
  assert.equal(row.details.reason, "maxSearchWork");
  assert.equal(row.details.pivots, 37);
  assert.equal(row.details.pivotLimit, 50);
  assert.equal(row.details.searchWorkLimit, 1000);
  assert.equal(row.details.caseId, "adder");
  assert.equal(row.details.viewStyle, "abc");
  assert.deepEqual(row.details.solver, stats.coordinateNsStats);
  assert.equal(row.details.error, undefined);
  assert.deepEqual(stats, before);
  assert.equal(experimentObservations({ stats: { coordinateNsTruncated: false } }, { id: "other", viewStyle: "standard" }), "");
});

test("whole-path spline search quota logs a scoped safe fallback without a fabricated exception", () => {
  const stats = { dotSplineSearchTruncated: true, dotSplineSearchTruncatedReason: "maxDotSplineWork",
    dotSplineSearchWork: 101, dotSplineSearchWorkLimit: 100, dotSplineRouteBudgetFallback: 2 };
  const original = structuredClone(stats);
  const row = JSON.parse(experimentObservations({ stats }, { id: "curve-case", viewStyle: "abc" }));
  assert.equal(row.level, "warning");
  assert.equal(row.details.operation, "aig-fast-layout-dot-spline");
  assert.equal(row.details.code, "AIG_DOT_SPLINE_SEARCH_TRUNCATED");
  assert.equal(row.details.reason, "maxDotSplineWork");
  assert.equal(row.details.caseId, "curve-case");
  assert.equal(row.details.viewStyle, "abc");
  assert.equal(row.details.searchWork, 101);
  assert.equal(row.details.limit, 100);
  assert.equal(row.details.routeBudgetFallbacks, 2);
  assert.equal(row.details.error, undefined);
  assert.deepEqual(stats, original);
});

test("continuous corridor quota keeps its operation, scope and original result separate", () => {
  const stats = { dotCorridorSearchTruncated: true, dotCorridorSearchTruncatedReason: "maxDotCorridorWork",
    dotCorridorSearchWork: 101, dotCorridorSearchWorkLimit: 100, dotCorridorRouteBudgetFallback: 4 };
  const original = structuredClone(stats);
  const row = JSON.parse(experimentObservations({ stats }, { id: "fanout", viewStyle: "standard" }));
  assert.equal(row.level, "warning");
  assert.equal(row.details.operation, "aig-fast-layout-dot-corridor");
  assert.equal(row.details.code, "AIG_DOT_CORRIDOR_SEARCH_TRUNCATED");
  assert.equal(row.details.reason, "maxDotCorridorWork");
  assert.equal(row.details.caseId, "fanout");
  assert.equal(row.details.viewStyle, "standard");
  assert.equal(row.details.searchWork, 101);
  assert.equal(row.details.limit, 100);
  assert.equal(row.details.routeBudgetFallbacks, 4);
  assert.equal(row.details.error, undefined);
  assert.deepEqual(stats, original);
  assert.equal(experimentObservations({ status: "cancelled" }, { id: "other", viewStyle: "abc" }), "");
});

test("rank search truncation reports feasible source ranks with independent operation scope", () => {
  const stats = { rankNsTruncated: true, rankNsTruncationReason: 'maxPivots', rankNsPivots: 12,
    rankNsPivotLimit: 12, rankNsSearchWorkLimit: 1000, rankNsStats: { searchWork: 900 } };
  const row = JSON.parse(experimentObservations({ stats }, { id: 'rank-case', viewStyle: 'abc' }));
  assert.equal(row.level, 'warning');
  assert.equal(row.details.operation, 'aig-fast-layout-ranks');
  assert.equal(row.details.code, 'AIG_RANK_SEARCH_TRUNCATED');
  assert.equal(row.details.reason, 'maxPivots');
  assert.equal(row.details.pivots, 12);
  assert.equal(row.details.caseId, 'rank-case');
  assert.equal(row.details.viewStyle, 'abc');
  assert.equal(row.details.error, undefined);
});
