import { iterateLocalRouteCandidates } from "./localRouteCandidates.js";
import { routeCandidateIsUsable } from "./routeCandidateValidation.js";
import { compareRouteScores, compareRouteCandidates, scoreRouteCandidate } from "./routeScoring.js";
import { createNodeSpatialIndex, RouteSegmentIndex } from "./spatialIndex.js";
import { DetourColumnScores } from "./detour_column_scores.js";

export function routeLocalOrthogonalEdge(context) {
  return selectLocalOrthogonalRoute(context).points;
}

export function selectLocalOrthogonalRoute(context) {
  const nodeIndex = context.nodeIndex || createNodeSpatialIndex(context.nodes);
  const routeContext = { ...context, nodeIndex, detourColumns: undefined };
  let bestUsableCandidate = null;
  let bestScore = null;
  let candidateCount = 0;
  const scoreContext = {
    reservedSegments: context.reservedSegments,
    net: context.net,
    netGroupKey: context.netGroupKey,
    edgeIntent: context.edgeIntent
  };
  // Opt in only with a private, stable index whose queryBox and countBox
  // see the same records. The positioned router updates it between edges.
  if (routeContext.reuseDetourColumns && routeContext.reservedSegments instanceof RouteSegmentIndex &&
      routeContext.reservedSegments === scoreContext.reservedSegments &&
      routeContext.net === scoreContext.net && routeContext.netGroupKey === scoreContext.netGroupKey) {
    routeContext.detourColumns = scoreContext.detourColumns = new DetourColumnScores();
  }
  for (const candidate of iterateLocalRouteCandidates(routeContext)) {
    candidateCount += 1;
    const usable = routeCandidateIsUsable(candidate.points, {
      source: context.source,
      target: context.target,
      nodes: context.nodes,
      nodeIndex,
      net: context.net,
      netGroupKey: context.netGroupKey,
      reservedSegments: context.reservedSegments
    }, {
      allowNodePaddingBoundary: true,
      rejectReservedOverlaps: true
    });
    if (!usable) continue;
    const score = scoreRouteCandidate(candidate, scoreContext);
    if (score.crossings === 0) {
      return { ...candidate, status: "routed" };
    }
    if (!bestUsableCandidate ||
      (context.reuseCandidateScores ? compareRouteScores(score, bestScore) :
        compareRouteCandidates(candidate, bestUsableCandidate, scoreContext)) < 0) {
      bestScore = score;
      bestUsableCandidate = candidate;
    }
  }
  if (bestUsableCandidate) return { ...bestUsableCandidate, status: "routed" };
  return {
    kind: "unroutable",
    status: "unroutable",
    points: [],
    diagnostics: [{
      code: "local-route-unroutable",
      candidateCount,
      sourceNodeId: context.source?.id,
      targetNodeId: context.target?.id,
      netGroupKey: context.netGroupKey
    }]
  };
}
