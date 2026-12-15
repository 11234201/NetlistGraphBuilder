import { getNetGroupKey } from "./layoutTopology.js";
import { getConnectionPoint, getPort } from "./nodeGeometry.js";
import { countRouteConflicts, getRouteSegments } from "./orthogonalRouting.js";
import { routeCandidateIsUsable, routeOverlapsReserved } from "./routeCandidateValidation.js";
import { RouteSegmentIndex } from "./spatialIndex.js";

// Keep a translated node's complete set of independent terminal legs together.
// Shared trees, moved pairs and unrelated obstructions stay with the router.
export function collectTerminalTranslations(graph, {
  nodeById, changedNodeIds, nodeIndex, reservedSegments, invalidated, affectedNetGroupKeys
}) {
  const groups = new Map(), blocked = new Set(), edges = new Map(), nodeIds = new Set();
  const independent = new Map();
  for (const route of graph.wireRoutes) {
    if (affectedNetGroupKeys.has(route.netGroupKey) && route.logicalEdgeIds?.length === 1 &&
        route.topology === "tree" && !route.treeFallback) {
      independent.set(route.netGroupKey, route.logicalEdgeIds[0]);
    }
  }
  for (const edge of invalidated) {
    const sourceMoved = changedNodeIds.has(edge.source), targetMoved = changedNodeIds.has(edge.target);
    if (sourceMoved === targetMoved || independent.get(getNetGroupKey(edge)) !== String(edge.id)) {
      if (sourceMoved) blocked.add(edge.source);
      if (targetMoved) blocked.add(edge.target);
      continue;
    }
    const id = sourceMoved ? edge.source : edge.target;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(edge);
  }
  const retained = new RouteSegmentIndex();
  for (const [id, group] of groups) {
    if (blocked.has(id)) continue;
    const replacements = [];
    const pending = new RouteSegmentIndex();
    for (const edge of group) {
      const points = stretchTerminal(edge, id, nodeById, nodeIndex, reservedSegments);
      const key = getNetGroupKey(edge);
      if (!points || routeOverlapsReserved(points, edge.net, retained, key) ||
          routeOverlapsReserved(points, edge.net, pending, key)) break;
      pending.push(...getRouteSegments(points, edge.net, key));
      replacements.push({ ...edge, points, routeStrategy: "terminal-stretch" });
    }
    if (replacements.length !== group.length) continue;
    nodeIds.add(id);
    for (const edge of replacements) {
      edges.set(edge.id, edge);
      retained.push(...getRouteSegments(edge.points, edge.net, getNetGroupKey(edge)));
    }
  }
  return { edges, nodeIds };
}

function stretchTerminal(edge, id, nodeById, nodeIndex, reservedSegments) {
  const source = nodeById.get(edge.source), target = nodeById.get(edge.target);
  if (!source || !target || !(edge.points?.length >= 2)) return null;
  const from = id === edge.source;
  const endpoint = from ? source : target, pin = from ? edge.sourcePin : edge.targetPin;
  const role = from ? "source" : "target";
  const port = getPort(endpoint, pin, role);
  if (!port || pin == null || port.side !== (from ? "right" : "left") ||
      ![port.id, port.pin, port.rawPin].includes(pin)) return null;
  const point = getConnectionPoint(endpoint, pin, role);
  const points = edge.points.slice();
  const index = from ? 0 : points.length - 1;
  const previous = points[index], adjacent = from ? points[1] : points.at(-2);
  if (point.y !== previous.y || point.y !== adjacent.y ||
      Math.sign(point.x - adjacent.x) !== (from ? -1 : 1) ||
      Math.sign(previous.x - adjacent.x) !== (from ? -1 : 1)) return null;
  points[index] = point;
  const netGroupKey = getNetGroupKey(edge);
  if (!routeCandidateIsUsable(points, { source, target, nodeIndex, reservedSegments, net: edge.net, netGroupKey },
    { allowNodePaddingBoundary: true, rejectReservedOverlaps: true })) return null;
  // Only an extension can introduce a new crossing against an untouched net.
  if (Math.abs(point.x - adjacent.x) > Math.abs(previous.x - adjacent.x) &&
      countRouteConflicts([previous, point], reservedSegments, edge.net, 1, netGroupKey)) return null;
  return points;
}
