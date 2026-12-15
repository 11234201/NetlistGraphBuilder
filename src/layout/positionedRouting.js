import { DEFAULT_LAYOUT_PROVIDER_ID } from "./providerDefaults.js";
import { getNodeVerticalBounds } from "./localRouteCandidates.js";
import { selectLocalOrthogonalRoute } from "./localOrthogonalRouter.js";
import { collectTerminalTranslations } from "./terminal_translations.js";
import { preservesRouteQuality } from "./routeScoring.js";
import {
  buildNodePorts,
  computeWorldBoundsWithRoutes,
  computeLegacyViewportReference,
  getConnectionPoint
} from "./nodeGeometry.js";
import { normalizeNodeOverrides, normalizeNodePosition, normalizeNodePositionOverrides } from "./nodeOverrides.js";
import { normalizeLayoutPolicy } from "./layoutPolicy.js";
import {
  getRouteSegments
} from "./orthogonalRouting.js";
import { createNodeSpatialIndex, RouteSegmentIndex } from "./spatialIndex.js";
import { placeWireLabelsIncremental } from "./wireLabelPlacement.js";
import { createFanoutPriorityComparator, getNetGroupKey } from "./layoutTopology.js";
import {
  collectRerouteEdgeIds,
  expandRerouteEdgeIdsByNetGroup
} from "./rerouteInvalidation.js";
import { updateWireRoutes } from "./wireRoutes.js";
import { finalizeLayoutGraph } from "./layoutValidator.js";
import { resizeMeasuredPorts } from "./measured_geometry.js";
import { getGraphBounds } from "../foundation/world_bounds.js";

// Optional placements may be declined (null) by the invalidation budget or
// the route-quality guard. Neither preference applies to explicit edits.
export function applyPositionedOverrides(positionedGraph, options = {}) {
  // The cached-validation fast path can omit the geometry audit, never the
  // explicit rectangle contract. Checking its four fields is constant work.
  if (Object.hasOwn(positionedGraph, "bounds")) {
    const bounds = getGraphBounds(positionedGraph);
    if (positionedGraph.width !== bounds.width || positionedGraph.height !== bounds.height) {
      positionedGraph = { ...positionedGraph, bounds, width: bounds.width, height: bounds.height };
    }
  }
  const nodePositions = normalizeNodePositionOverrides(options.nodePositions);
  const nodeSizes = normalizeNodeOverrides(options.nodeSizes);
  if (nodePositions.size === 0 && nodeSizes.size === 0) return positionedGraph;

  const { cellPinPitch, margin } = normalizeLayoutPolicy(options.layoutPolicy).spacing;
  const { nodes, changedNodeIds } = applyNodeOverrides(positionedGraph.nodes, nodePositions, nodeSizes, cellPinPitch,
    positionedGraph.layoutStatus === "routed");
  if (!changedNodeIds.size) return positionedGraph;
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const changedNodes = nodes.filter((node) => changedNodeIds.has(node.id));
  const initialRerouteEdgeIds = collectRerouteEdgeIds(
    positionedGraph.edges,
    changedNodes,
    changedNodeIds
  );
  const rerouteEdgeIds = options.expandNetGroups === false
    ? initialRerouteEdgeIds
    : expandRerouteEdgeIdsByNetGroup(
      positionedGraph.edges,
      initialRerouteEdgeIds
    );
  if (rerouteEdgeIds.size > (options.maximumRerouteEdges ?? Infinity)) return null;
  const nodeIndex = createNodeSpatialIndex(nodes);
  const verticalBounds = getNodeVerticalBounds(nodes);
  const reservedSegments = new RouteSegmentIndex(positionedGraph.edges
    .filter((edge) => !rerouteEdgeIds.has(edge.id))
    .flatMap((edge) => getOwnedRouteSegments(edge)));

  const compareEdges = createFanoutPriorityComparator(positionedGraph.edges);
  const invalidated = positionedGraph.edges.filter(edge => rerouteEdgeIds.has(edge.id)).sort(compareEdges);
  const affectedNetGroupKeys = new Set(invalidated.map(getNetGroupKey));
  const guard = options.preserveRouteQuality && positionedGraph.wireRoutes?.length > 0;
  const translated = guard && !nodeSizes.size && invalidated.length
    ? collectTerminalTranslations(positionedGraph, { nodeById, changedNodeIds, nodeIndex,
      reservedSegments, invalidated, affectedNetGroupKeys }) : null;
  const routedById = new Map(translated?.edges);
  for (const edge of routedById.values()) reservedSegments.pushUnique(...getOwnedRouteSegments(edge));
  for (const edge of invalidated) {
    if (routedById.has(edge.id)) continue;
    options.signal?.throwIfAborted();
    const source = nodeById.get(edge.source);
    const target = nodeById.get(edge.target);
    if (!source || !target) {
      routedById.set(edge.id, edge);
      continue;
    }
    const start = getConnectionPoint(source, edge.sourcePin, "source");
    const end = getConnectionPoint(target, edge.targetPin, "target");
    const reuseScores = positionedGraph.layoutProvider === DEFAULT_LAYOUT_PROVIDER_ID;
    const route = selectLocalOrthogonalRoute({
      reuseCandidateScores: reuseScores,
      reuseDetourColumns: reuseScores,
      source,
      target,
      start,
      end,
      nodes,
      nodeIndex,
      verticalBounds,
      margin,
      net: edge.net,
      netGroupKey: getNetGroupKey(edge),
      reservedSegments
    });
    const points = route.status === "unroutable" ? [] : route.points;
    const routedEdge = {
      ...edge,
      points,
      routeKind: route.status === "unroutable" ? "unroutable" : "positioned-override",
      routeStatus: route.status || "routed",
      routeDiagnostics: route.diagnostics,
      routeStrategy: route.kind,
      labelPoint: points[Math.max(1, points.length - 2)] || end,
      labelAnchor: "end"
    };
    reservedSegments.pushUnique(...getOwnedRouteSegments({ ...edge, points }));
    routedById.set(edge.id, routedEdge);
  }
  const finish = (nodes, changedNodeIds, routedById, edgeIds, keys) => {
    options.signal?.throwIfAborted();
    const result = finalizeOverrides(positionedGraph, options, {
      nodes, changedNodeIds, routedById, rerouteEdgeIds: edgeIds, affectedNetGroupKeys: keys, compareEdges, margin
    });
    if (guard && result.layoutStatus === "routed" && !preservesRouteQuality(positionedGraph, result, edgeIds, keys)) {
      return null;
    }
    return result;
  };
  const candidate = finish(nodes, changedNodeIds, routedById, rerouteEdgeIds, affectedNetGroupKeys);
  if (candidate?.layoutStatus === "routed" || !translated?.edges.size || translated.edges.size === invalidated.length) {
    return candidate;
  }
  // Retain independent stretches if the mixed batch regressed. Rebuild and
  // validate once against the original obstacles, without any further search.
  const retainedNodes = positionedGraph.nodes.map(node => translated.nodeIds.has(node.id) ? nodeById.get(node.id) : node);
  return finish(retainedNodes, translated.nodeIds, translated.edges, new Set(translated.edges.keys()),
    new Set([...translated.edges.values()].map(getNetGroupKey)));
}

function finalizeOverrides(positionedGraph, options, {
  nodes, changedNodeIds, routedById, rerouteEdgeIds, affectedNetGroupKeys, compareEdges, margin
}) {
  const changedNodes = nodes.filter(node => changedNodeIds.has(node.id));
  const routedEdges = positionedGraph.edges.map((edge) => routedById.get(edge.id) || edge);
  const edges = placeWireLabelsIncremental(routedEdges, nodes, {
    compareEdges,
    previousEdges: positionedGraph.edges,
    affectedEdgeIds: rerouteEdgeIds,
    changedNodeGeometries: [...positionedGraph.nodes.filter(node => changedNodeIds.has(node.id)), ...changedNodes]
  });
  const wireRoutes = updateWireRoutes(
    edges,
    positionedGraph.wireRoutes,
    affectedNetGroupKeys,
    { measuredRoutes: positionedGraph.layoutProvider === DEFAULT_LAYOUT_PROVIDER_ID ||
        positionedGraph.layoutProvider === "elk-layered" }
  );
  // One strict collection owns both the signed envelope and the legacy camera
  // reference. An edit never rebases untouched components or scans twice.
  const bounds = computeWorldBoundsWithRoutes(nodes, edges, wireRoutes);
  const adjustedGraph = {
    ...positionedGraph,
    nodes,
    edges,
    wireRoutes,
    bounds,
    width: bounds.width,
    height: bounds.height,
    ...computeLegacyViewportReference(bounds, margin),
    hasPositionOverrides: true
  };
  return canReusePositionedValidation(options, edges, rerouteEdgeIds)
    ? adjustedGraph
    : finalizeLayoutGraph(adjustedGraph);
}

export function canReusePositionedValidation(options, edges, rerouteEdgeIds) {
  if (options.validate !== false) return false;
  return !edges.some((edge) =>
    rerouteEdgeIds.has(edge.id) && (edge.routeStatus === "unroutable" || edge.routeKind === "unroutable")
  );
}

function getOwnedRouteSegments(edge) {
  const physicalOwner = getNetGroupKey(edge);
  return getRouteSegments(edge.points || [], edge.net, physicalOwner)
    .map((segment) => ({ ...segment, physicalOwner, netGroupKey: physicalOwner }));
}

function applyNodeOverrides(nodes, nodePositions, nodeSizes, cellPinPitch, hasValidatedGeometry) {
  const changedNodeIds = hasValidatedGeometry ? new Set() : new Set([...nodePositions.keys(), ...nodeSizes.keys()]);
  const nextNodes = nodes.map(node => {
    const position = nodePositions.get(node.id);
    const size = nodeSizes.get(node.id);
    if (hasValidatedGeometry) {
      if ((position?.x ?? node.x) === node.x && (position?.y ?? node.y) === node.y &&
          (size?.width ?? node.width) === node.width && (size?.height ?? node.height) === node.height) return { ...node };
      changedNodeIds.add(node.id);
    }
    return getNodeOverrideGeometry(node, position, size, cellPinPitch);
  });
  return { nodes: nextNodes, changedNodeIds };
}

export function getNodeOverrideGeometry(node, position, size, cellPinPitch) {
  const coordinates = position == null ? null : normalizeNodePosition(position);
  const next = {
    ...node,
    x: coordinates?.x ?? node.x,
    y: coordinates?.y ?? node.y,
    width: size?.width ?? node.width,
    height: size?.height ?? node.height
  };
  next.ports = next.portLayout ? resizeMeasuredPorts(next) : buildNodePorts(next, next, cellPinPitch);
  return next;
}
