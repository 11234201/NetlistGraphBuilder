import {
  compactOrthogonalPoints,
  ensureVisibleTargetCornerLaneY,
  getEndpointLaneInset,
  getTargetApproachPoint,
  getTargetLaneInset
} from "./orthogonalRouting.js";
import {
  collectLocalLaneYs,
  queryReservedSegments
} from "./routeLaneCandidates.js";
import { ROUTE_SEARCH_LIMITS } from "./routeSearchPolicy.js";

export function* iterateLocalRouteCandidates(context) {
  const {
    source,
    target,
    start,
    end,
    nodes,
    nodeIndex,
    margin,
    reservedSegments,
    net,
    netGroupKey
  } = context;
  const routeEnd = getTargetApproachPoint(target, end);

  if (Math.abs(start.x - end.x) < 0.5 || (
    start.x <= end.x && Math.abs(start.y - end.y) < 0.5
  )) {
    yield candidate("direct", [start, end]);
  }

  if (start.x < routeEnd.x) {
    const endpointClearance = getTargetLaneInset(target, end, routeEnd.x - start.x);
    const minChannelX = start.x + endpointClearance;
    const maxChannelX = routeEnd.x - endpointClearance;
    if (minChannelX <= maxChannelX) {
      const middleX = (minChannelX + maxChannelX) / 2;
      for (const channelX of alternatingCandidates(
        middleX,
        margin,
        ROUTE_SEARCH_LIMITS.localChannelAlternatives
      )) {
        if (channelX < minChannelX || channelX > maxChannelX) continue;
        yield candidate("channel", [
          start,
          { x: channelX, y: start.y },
          { x: channelX, y: routeEnd.y },
          routeEnd,
          end
        ]);
      }
    }
  }

  const verticalBounds = context.verticalBounds || getNodeVerticalBounds(nodes);
  yield* iterateLocalDetours(
    start,
    routeEnd,
    end,
    target,
    verticalBounds,
    nodeIndex,
    reservedSegments,
    net,
    netGroupKey,
    context.detourColumns
  );
  yield* iterateOuterLanes(start, routeEnd, end, source, target, verticalBounds, margin);
}

function* iterateLocalDetours(
  start,
  end,
  finalEnd,
  target,
  verticalBounds,
  nodeIndex,
  reservedSegments,
  net,
  netGroupKey,
  detourColumns
) {
  const padding = 8;
  const forward = start.x < end.x;
  const horizontalGap = Math.abs(end.x - start.x);
  const sourceInset = getEndpointLaneInset(forward, horizontalGap);
  const targetInset = getTargetLaneInset(target, finalEnd, end.x - start.x);
  const sourceLaneX = start.x + sourceInset;
  const targetLaneX = end.x - targetInset;
  const minRouteX = Math.min(sourceLaneX, targetLaneX);
  const maxRouteX = Math.max(sourceLaneX, targetLaneX);
  const [minNodeY, maxNodeY] = verticalBounds;
  const relevantNodes = nodeIndex.query({
    left: minRouteX - padding,
    right: maxRouteX + padding,
    top: minNodeY - padding,
    bottom: maxNodeY + padding
  });
  const box = {
    left: minRouteX - padding,
    right: maxRouteX + padding,
    top: minNodeY - padding,
    bottom: maxNodeY + padding
  };
  const relevantSegments = queryReservedSegments(reservedSegments, box, net, netGroupKey);
  const laneYs = collectLocalLaneYs({
    sourceY: start.y,
    targetY: end.y,
    nodes: relevantNodes,
    segments: relevantSegments,
    padding
  });

  detourColumns?.prepare(box, relevantSegments, sourceLaneX, targetLaneX);
  for (const laneY of laneYs) {
    const visibleLaneY = ensureVisibleTargetCornerLaneY(
      laneY,
      end.y,
      target,
      finalEnd,
      padding
    );
    yield candidate("local-detour", [
      start,
      { x: sourceLaneX, y: start.y },
      { x: sourceLaneX, y: visibleLaneY },
      { x: targetLaneX, y: visibleLaneY },
      { x: targetLaneX, y: end.y },
      end,
      finalEnd
    ]);
  }
}

function* iterateOuterLanes(start, end, finalEnd, source, target, verticalBounds, margin) {
  const [minY, maxY] = verticalBounds;
  // A fixed outer sample is part of the routing contract. Scaling retries by
  // node count makes manual-adjust routing degrade quadratically on large
  // focused views without adding new geometric information.
  const attempts = ROUTE_SEARCH_LIMITS.minimumOuterLaneAttempts;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const sourceLaneX = source.x + source.width + margin + attempt * margin;
    const targetLaneX = target.x - margin - attempt * margin;
    const laneYs = [minY - margin - attempt * margin, maxY + margin + attempt * margin]
      .toSorted((left, right) =>
        Math.abs(left - start.y) + Math.abs(left - end.y) -
        Math.abs(right - start.y) - Math.abs(right - end.y));
    for (const laneY of laneYs) {
      yield candidate("outer-lane", [
        start,
        { x: sourceLaneX, y: start.y },
        { x: sourceLaneX, y: laneY },
        { x: targetLaneX, y: laneY },
        { x: targetLaneX, y: end.y },
        end,
        finalEnd
      ]);
    }
  }
}

export function getNodeVerticalBounds(nodes) {
  if (!nodes || nodes.length === 0) return [0, 0];
  let minimum = Infinity;
  let maximum = -Infinity;
  for (const node of nodes) {
    minimum = Math.min(minimum, node.y);
    maximum = Math.max(maximum, node.y + node.height);
  }
  return [minimum, maximum];
}

function candidate(kind, points) {
  return { kind, points: compactOrthogonalPoints(points) };
}

function alternatingCandidates(center, pitch, count) {
  const values = [center];
  for (let index = 1; index <= count; index += 1) {
    values.push(center + index * pitch, center - index * pitch);
  }
  return values;
}
