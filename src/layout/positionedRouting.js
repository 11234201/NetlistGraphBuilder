import { DEFAULT_LAYOUT_PROVIDER_ID } from "./providerDefaults.js";
import { getNodeVerticalBounds } from "./localRouteCandidates.js";
import { selectLocalOrthogonalRoute } from "./localOrthogonalRouter.js";
import {
  buildNodePorts,
  computeBoundsWithRoutes,
  computeSafeLayoutExtent,
  getConnectionPoint,
  translateLayoutGeometry
} from "./nodeGeometry.js";
import { normalizeNodeOverrides } from "./nodeOverrides.js";
import {
  getRouteSegments
} from "./orthogonalRouting.js";
import { createNodeSpatialIndex, RouteSegmentIndex } from "./spatialIndex.js";
import { placeWireLabelsIncremental } from "./wireLabelPlacement.js";
import { createFanoutPriorityComparator } from "./layoutTopology.js";
import {
  collectRerouteEdgeIds,
  expandRerouteEdgeIdsByNetGroup
} from "./rerouteInvalidation.js";
import { updateWireRoutes } from "./wireRoutes.js";
import { getNetGroupKey } from "./layoutTopology.js";
import { finalizeLayoutGraph } from "./layoutValidator.js";
import { resizeMeasuredPorts } from "./measured_geometry.js";
import { getGraphBounds } from "../foundation/world_bounds.js";

// An optional candidate may bound its precise invalidated route set. A null
// result means the budget declined the candidate before local routing began.
export function applyPositionedOverrides(positionedGraph, options = {}) {
  // The cached-validation fast path can omit the geometry audit, never the
  // explicit rectangle contract. Checking its four fields is constant work.
  if (Object.hasOwn(positionedGraph, "bounds")) {
    const bounds = getGraphBounds(positionedGraph);
    if (positionedGraph.width !== bounds.width || positionedGraph.height !== bounds.height) {
      positionedGraph = { ...positionedGraph, bounds, width: bounds.width, height: bounds.height };
    }
  }
  const nodePositions = normalizeNodeOverrides(options.nodePositions);
  const nodeSizes = normalizeNodeOverrides(options.nodeSizes);
  if (nodePositions.size === 0 && nodeSizes.size === 0) return positionedGraph;

  const cellPinPitch = options.layoutPolicy?.spacing?.cellPinPitch;
  const margin = options.layoutPolicy?.spacing?.margin || 48;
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
  const affectedNetGroupKeys = new Set(
    positionedGraph.edges
      .filter((edge) => rerouteEdgeIds.has(edge.id))
      .map((edge) => getNetGroupKey(edge))
  );
  const reservedSegments = new RouteSegmentIndex(positionedGraph.edges
    .filter((edge) => !rerouteEdgeIds.has(edge.id))
    .flatMap((edge) => getOwnedRouteSegments(edge)));

  const compareEdges = createFanoutPriorityComparator(positionedGraph.edges);
  const routedById = new Map();
  for (const edge of positionedGraph.edges.toSorted(compareEdges)) {
    if (!rerouteEdgeIds.has(edge.id)) {
      routedById.set(edge.id, edge);
      continue;
    }
    const source = nodeById.get(edge.source);
    const target = nodeById.get(edge.target);
    if (!source || !target) {
      routedById.set(edge.id, edge);
      continue;
    }
    const start = getConnectionPoint(source, edge.sourcePin, "source");
    const end = getConnectionPoint(target, edge.targetPin, "target");
    const route = selectLocalOrthogonalRoute({
      reuseCandidateScores: positionedGraph.layoutProvider === DEFAULT_LAYOUT_PROVIDER_ID,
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
  const routedEdges = positionedGraph.edges.map((edge) => routedById.get(edge.id) || edge);
  let edges = placeWireLabelsIncremental(routedEdges, nodes, {
    compareEdges,
    previousEdges: positionedGraph.edges,
    affectedEdgeIds: rerouteEdgeIds,
    changedNodeGeometries: [...positionedGraph.nodes.filter(node => changedNodeIds.has(node.id)), ...changedNodes]
  });
  let wireRoutes = updateWireRoutes(
    edges,
    positionedGraph.wireRoutes,
    affectedNetGroupKeys,
    { measuredRoutes: positionedGraph.layoutProvider === DEFAULT_LAYOUT_PROVIDER_ID ||
        positionedGraph.layoutProvider === "elk-layered" }
  );
  const bounds = computeBoundsWithRoutes(nodes, edges, wireRoutes);
  const translation = { x: Math.max(0, -bounds.left), y: Math.max(0, -bounds.top) };
  if (translation.x || translation.y) {
    // Incremental routing can share untouched edges/trees with the provider.
    // Rebase writable frames before translating or discarding a candidate.
    edges = edges.map(edge => ({ ...edge }));
    wireRoutes = wireRoutes.map(route => ({ ...route }));
    translateLayoutGeometry(nodes, edges, wireRoutes, translation);
  }
  const normalizedBounds = computeBoundsWithRoutes(nodes, edges, wireRoutes);
  const safeExtent = computeSafeLayoutExtent(normalizedBounds, margin);
  const adjustedGraph = {
    ...positionedGraph,
    nodes,
    edges,
    wireRoutes,
    bounds: { x: 0, y: 0, ...safeExtent },
    width: safeExtent.width,
    height: safeExtent.height,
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
  const next = {
    ...node,
    x: position?.x ?? node.x,
    y: position?.y ?? node.y,
    width: size?.width ?? node.width,
    height: size?.height ?? node.height
  };
  next.ports = next.portLayout ? resizeMeasuredPorts(next) : buildNodePorts(next, next, cellPinPitch);
  return next;
}
