import { createProcessLog } from "../../../src/app/processLog.js";

// Called once by the owning experiment boundary, after a Worker outcome.
// A rejected candidate is ordinary bounded search, not an operation failure.
export function experimentObservations(record, scope) {
  const log = createProcessLog({ capacity: 9 });
  const context = { caseId: scope.id, viewStyle: scope.viewStyle };
  if (record.stats?.rankNsTruncated) log.append({ level: "warning", phase: "layout", message: "DAG rank search returned a complete feasible assignment at the budget",
    details: { operation: "aig-fast-layout-ranks", code: "AIG_RANK_SEARCH_TRUNCATED", ...context,
      reason: record.stats.rankNsTruncationReason, pivots: record.stats.rankNsPivots,
      pivotLimit: record.stats.rankNsPivotLimit, searchWorkLimit: record.stats.rankNsSearchWorkLimit,
      solver: record.stats.rankNsStats } });
  if (record.stats?.searchTruncated) log.append({ level: "warning", phase: "layout", message: "Ordering search returned its best complete state at the budget",
    details: { operation: "aig-fast-layout-ordering", code: "AIG_ORDERING_SEARCH_TRUNCATED", ...context,
      reason: record.stats.searchTruncatedReason, orderingSearchWork: record.stats.orderingSearchWork,
      limit: record.stats.orderingSearchWorkLimit } });
  if (record.stats?.coordinateNsTruncated) log.append({ level: "warning", phase: "layout", message: "Coordinate search returned its best feasible solution at the budget",
    details: { operation: "aig-fast-layout-coordinates", code: "AIG_COORDINATE_SEARCH_TRUNCATED", ...context,
      reason: record.stats.coordinateNsTruncationReason, pivots: record.stats.coordinateNsPivots,
      pivotLimit: record.stats.coordinateNsPivotLimit, searchWorkLimit: record.stats.coordinateNsSearchWorkLimit,
      solver: record.stats.coordinateNsStats } });
  if (record.stats?.smoothSearchTruncated) log.append({ level: "warning", phase: "layout", message: "Curve smoothing retained safe routes at the search budget",
    details: { operation: "aig-fast-layout-smoothing", code: "AIG_SMOOTHING_SEARCH_TRUNCATED", ...context,
      smoothSearchWork: record.stats.smoothSearchWork, limit: record.stats.smoothSearchWorkLimit,
      routeBudgetFallbacks: record.stats.smoothRouteBudgetFallback } });
  if (record.stats?.tautSearchTruncated) log.append({ level: "warning", phase: "layout", message: "Corridor routing retained safe routes at the search budget",
    details: { operation: "aig-fast-layout-taut-routing", code: "AIG_TAUT_SEARCH_TRUNCATED", ...context,
      tautSearchWork: record.stats.tautSearchWork, limit: record.stats.tautSearchWorkLimit,
      routeBudgetFallbacks: record.stats.tautRouteBudgetFallback } });
  if (record.stats?.dotSplineSearchTruncated) log.append({ level: "warning", phase: "layout", message: "Whole-path spline fitting retained certified fallback routes at the search budget",
    details: { operation: "aig-fast-layout-dot-spline", code: "AIG_DOT_SPLINE_SEARCH_TRUNCATED", ...context,
      reason: record.stats.dotSplineSearchTruncatedReason, searchWork: record.stats.dotSplineSearchWork,
      limit: record.stats.dotSplineSearchWorkLimit, routeBudgetFallbacks: record.stats.dotSplineRouteBudgetFallback } });
  if (record.stats?.dotCorridorSearchTruncated) log.append({ level: "warning", phase: "layout", message: "Continuous corridor construction or proof retained prior routes at the search budget",
    details: { operation: "aig-fast-layout-dot-corridor", code: "AIG_DOT_CORRIDOR_SEARCH_TRUNCATED", ...context,
      reason: record.stats.dotCorridorSearchTruncatedReason, searchWork: record.stats.dotCorridorSearchWork,
      limit: record.stats.dotCorridorSearchWorkLimit, routeBudgetFallbacks: record.stats.dotCorridorRouteBudgetFallback } });
  for (const [provider, quality] of [["candidate", record.quality], ["graphviz", record.baseline?.quality]]) {
    if (quality?.incomplete) log.append({ level: "warning", phase: "layout", message: "Curve quality evaluation is incomplete",
      details: { operation: "aig-fast-layout-evaluation", code: "AIG_CURVE_EVALUATION_INCOMPLETE", ...context,
        provider, reasons: quality.incompleteReasons, work: quality.work } });
  }
  return log.size ? log.toJsonLines() : "";
}
