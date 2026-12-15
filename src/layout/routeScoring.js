import { countRouteConflicts, near } from "./orthogonalRouting.js";
import { compareGraphEdges } from "./layoutTopology.js";
import { RouteSegmentIndex } from "./spatialIndex.js";

export const DEFAULT_ROUTE_COSTS = Object.freeze({
  crossing: 100000,
  primaryBend: 120,
  secondaryFanoutBend: 40,
  length: 1
});

export function scoreRouteCandidate(candidate, context = {}) {
  const costs = context.costs
    ? { ...DEFAULT_ROUTE_COSTS, ...context.costs }
    : DEFAULT_ROUTE_COSTS;
  const points = candidate.points || [];
  const crossings = countRouteConflicts(
    points,
    context.reservedSegments || [],
    context.net,
    context.maximumCrossings ?? Infinity,
    context.netGroupKey,
    context.detourColumns && candidate.kind === "local-detour" ? context.detourColumns : undefined
  );
  const bends = Math.max(0, points.length - 2);
  const length = getRouteLength(points);
  const secondaryFanout = context.edgeIntent?.fanout > 1 && !context.edgeIntent.isPrimary;
  const bendCost = secondaryFanout ? costs.secondaryFanoutBend : costs.primaryBend;
  return {
    total: crossings * costs.crossing + bends * bendCost + length * costs.length,
    crossings,
    bends,
    length,
    bendCost
  };
}

export function compareRouteCandidates(left, right, context = {}) {
  const leftScore = scoreRouteCandidate(left, context);
  const rightScore = scoreRouteCandidate(right, context);
  return compareRouteScores(leftScore, rightScore);
}

export function compareRouteScores(leftScore, rightScore) {
  return leftScore.total - rightScore.total ||
    leftScore.crossings - rightScore.crossings ||
    leftScore.bends - rightScore.bends ||
    leftScore.length - rightScore.length;
}

export function getRouteLength(points) {
  let length = 0;
  for (let index = 0; index < points.length - 1; index += 1) {
    length += Math.abs(points[index + 1].x - points[index].x) +
      Math.abs(points[index + 1].y - points[index].y);
  }
  return length;
}

export function isOuterRoute(edge) {
  return edge.routeStrategy === "outer-lane" ||
    edge.routeKind === "obstacle-lane" ||
    edge.routeKind === "top-lane";
}

// An optional placement has to earn its shorter terminal gap. The necessary
// change in endpoint distance isn't a detour, even when many taps move.
export function preservesRouteQuality(before, after, edgeIds, netKeys) {
  const base = scoreRouteChanges(before, edgeIds, netKeys);
  const next = scoreRouteChanges(after, edgeIds, netKeys);
  if (next.outer > base.outer || next.crossings > base.crossings) return false;
  if (next.crossings < base.crossings || next.outer < base.outer) return true;
  if (!near(next.detour, base.detour)) return next.detour < base.detour;
  return next.bends <= base.bends;
}

function scoreRouteChanges(graph, edgeIds, netKeys) {
  let outer = 0, detour = 0, bends = 0, crossings = 0;
  for (const edge of graph.edges.filter(edge => edgeIds.has(edge.id)).sort(compareGraphEdges)) {
    const points = edge.points;
    if (isOuterRoute(edge)) outer++;
    detour += getRouteLength(points) - getRouteLength([points[0], points.at(-1)]);
    bends += points.length - 2;
  }
  // Only index the affected physical trees. Shared trunks count once and
  // crossings between two untouched trees cancel out of the comparison.
  const changed = new RouteSegmentIndex();
  for (const affected of [true, false]) {
    for (const route of graph.wireRoutes) {
      if (netKeys.has(route.netGroupKey) !== affected) continue;
      for (const segment of route.segments) {
        crossings += countRouteConflicts([segment.start, segment.end], changed, route.net, Infinity, route.netGroupKey);
      }
      // A shared trunk can contain thousands of collinear segments. Publish
      // the tree as a group so it never queries its own growing axis bucket.
      if (affected) for (const segment of route.segments) changed.push(segment);
    }
  }
  return { outer, detour, bends, crossings };
}
