import {
  getRouteSegments,
  nodeBox,
  orthogonalSegmentIntersectsBox
} from "./orthogonalRouting.js";
import {
  createNodeSpatialIndex,
  segmentBox,
  SpatialHashIndex
} from "./spatialIndex.js";
import { DEFAULT_WIRE_LABEL_OFFSETS } from "./wireLabelPolicy.js";
import { compareGraphEdges } from "./layoutTopology.js";
import {
  createEdgeRouteSegmentIndex,
  createIncrementalEdgeRouteSegmentIndex
} from "./routeSegmentIndex.js";

const labelSidePadding = 3;
const labelAscent = 13;
const labelDescent = 4;

export function placeWireLabels(edges, nodes, options = {}) {
  const collisionIndexes = {
    nodes: createNodeSpatialIndex(nodes),
    segments: createEdgeRouteSegmentIndex(edges),
    labels: new SpatialHashIndex()
  };
  const placedById = new Map();
  const compareEdges = options.compareEdges || compareGraphEdges;
  for (const edge of edges.toSorted(compareEdges)) {
    // Placement failures belong to the old geometry. Explicit visibility
    // choices remain authoritative when that geometry is rebuilt.
    if (edge.showLabel === false && !edge.labelPlacementHidden) {
      placedById.set(edge.id, edge);
      continue;
    }
    const placement = findClearLabelPlacement(
      edge,
      collisionIndexes,
      options
    );
    if (!placement) {
      placedById.set(edge.id, { ...edge, showLabel: false, labelPlacementHidden: true });
      continue;
    }
    collisionIndexes.labels.insert(placement, placement.box);
    placedById.set(edge.id, {
      ...edge,
      labelPoint: placement.point,
      labelAnchor: placement.anchor,
      showLabel: true,
      labelPlacementHidden: false
    });
  }
  return edges.map((edge) => placedById.get(edge.id) || edge);
}

/**
 * Place labels for invalidated edges while retaining the completed placement
 * of untouched edges. This is the label-side counterpart to incremental wire
 * route rebuilding used by node move/resize overrides.
 */
export function placeWireLabelsIncremental(edges, nodes, options = {}) {
  const previousEdges = options.previousEdges;
  const affectedEdgeIds = options.affectedEdgeIds;
  if (!Array.isArray(previousEdges) || !(affectedEdgeIds instanceof Set)) {
    return placeWireLabels(edges, nodes, options);
  }
  const rerouted = new Set([...affectedEdgeIds].map(String));
  const affected = new Set(rerouted);
  const compareEdges = options.compareEdges || compareGraphEdges;
  const collisionIndexes = {
    nodes: createNodeSpatialIndex(nodes),
    segments: createIncrementalEdgeRouteSegmentIndex(
      previousEdges,
      edges,
      rerouted
    ),
    labels: new SpatialHashIndex()
  };
  const previousById = new Map(previousEdges.map((edge) => [String(edge.id), edge]));
  invalidateNeighboringLabels(edges, previousById, rerouted, affected, collisionIndexes.segments, options);
  const placedById = new Map();

  // Reserve unchanged labels first so a moved edge cannot claim their space.
  for (const edge of edges) {
    if (affected.has(String(edge.id))) continue;
    const previous = previousById.get(String(edge.id));
    const preserved = previous ? {
      ...edge,
      labelPoint: previous.labelPoint,
      labelAnchor: previous.labelAnchor,
      showLabel: previous.showLabel,
      labelPlacementHidden: previous.labelPlacementHidden
    } : edge;
    placedById.set(edge.id, preserved);
    if (preserved.showLabel === false || !preserved.label || !preserved.labelPoint) continue;
    const width = estimateWireLabelWidth(preserved.label);
    const anchor = preserved.labelAnchor || "middle";
    collisionIndexes.labels.insert({ edgeId: preserved.id, box: labelBox(preserved.labelPoint, width, anchor) },
      labelBox(preserved.labelPoint, width, anchor));
  }

  for (const edge of edges.toSorted(compareEdges)) {
    if (!affected.has(String(edge.id))) continue;
    if (edge.showLabel === false && !edge.labelPlacementHidden) {
      placedById.set(edge.id, edge);
      continue;
    }
    const placement = findClearLabelPlacement(edge, collisionIndexes, options);
    if (!placement) {
      placedById.set(edge.id, { ...edge, showLabel: false, labelPlacementHidden: true });
      continue;
    }
    collisionIndexes.labels.insert(placement, placement.box);
    placedById.set(edge.id, {
      ...edge,
      labelPoint: placement.point,
      labelAnchor: placement.anchor,
      showLabel: true,
      labelPlacementHidden: false
    });
  }
  return edges.map((edge) => placedById.get(edge.id) || edge);
}

function invalidateNeighboringLabels(edges, previousById, rerouted, affected, segments, options) {
  if (affected.size >= edges.length || options.checkCollisions === false) return;
  const offsets = options.baselineOffsets || DEFAULT_WIRE_LABEL_OFFSETS;
  const minOffset = Math.min(0, ...offsets), maxOffset = Math.max(0, ...offsets);
  const currentById = new Map(edges.map(edge => [String(edge.id), edge]));
  const visitObstacle = (bounds, overlaps, mode) => {
    // A horizontal route supports a label within the configured baselines.
    // Query only that band, then use the same candidates as placement.
    const support = { left: bounds.left - labelSidePadding, right: bounds.right + labelSidePadding,
      top: bounds.top - maxOffset - labelDescent, bottom: bounds.bottom - minOffset + labelAscent };
    for (const segment of segments.queryBox(support)) {
      const id = String(segment.edgeId);
      if (affected.has(id) || Math.abs(segment.start.y - segment.end.y) >= 0.5) continue;
      const edge = currentById.get(id);
      if (!edge || (edge.showLabel === false && !edge.labelPlacementHidden) || (!edge.label && !options.includeEmpty)) continue;
      if (mode === "hidden" && !edge.labelPlacementHidden) continue;
      const width = estimateWireLabelWidth(edge.label), padding = getMinimumPadding(edge, options);
      const previous = previousById.get(id);
      if (previous?.showLabel !== false && previous?.labelPoint &&
          overlaps(labelBox(previous.labelPoint, width, previous.labelAnchor || "middle"))) {
        affected.add(id);
        continue;
      }
      // New wires only invalidate an existing label they actually touch.
      if (mode === "placed") continue;
      for (const { box } of placementsForSegment(segment, width, padding, offsets)) {
        if (!overlaps(box)) continue;
        affected.add(id);
        break;
      }
    }
  };
  const visitBox = (bounds, mode) => visitObstacle(bounds, candidate => boxesOverlap(bounds, candidate), mode);
  const visitWire = (edge, mode) => {
    for (const segment of getRouteSegments(edge?.points || [], edge?.net)) {
      visitObstacle(segmentBox(segment), candidate => orthogonalSegmentIntersectsBox(segment.start, segment.end, candidate), mode);
    }
  };
  for (const node of options.changedNodeGeometries || []) visitBox(nodeBox(node));
  for (const id of rerouted) {
    const previous = previousById.get(id), current = currentById.get(id);
    if (previous?.showLabel !== false && previous?.labelPoint && previous.label) {
      // Released text space can recover a hidden label; keep other visible
      // placements unless their supporting geometry or clearance changes.
      visitBox(labelBox(previous.labelPoint, estimateWireLabelWidth(previous.label), previous.labelAnchor || "middle"), "hidden");
    }
    const oldPoints = previous?.points || [], newPoints = current?.points || [];
    if (oldPoints.length !== newPoints.length || oldPoints.some((point, index) =>
      point.x !== newPoints[index].x || point.y !== newPoints[index].y)) {
      visitWire(previous);
      visitWire(current, "placed");
    }
  }
}

export function estimateWireLabelWidth(label) {
  return Math.max(12, String(label || "").length * 6.5);
}

function findClearLabelPlacement(edge, collisionIndexes, options) {
  const label = String(edge.label || "");
  if (!label && !options.includeEmpty) return null;
  const labelWidth = estimateWireLabelWidth(label);
  const minimumPadding = getMinimumPadding(edge, options);
  const candidates = getHorizontalCandidates(edge, labelWidth + minimumPadding, options.order);
  const baselineOffsets = options.baselineOffsets || DEFAULT_WIRE_LABEL_OFFSETS;

  if (options.preferExisting && edge.labelPoint) {
    const anchor = edge.labelAnchor || "start";
    const preferred = {
      point: edge.labelPoint,
      anchor,
      box: labelBox(edge.labelPoint, labelWidth, anchor)
    };
    if (placementIsClear(preferred, edge, null, collisionIndexes, options)) {
      return preferred;
    }
  }

  for (const segment of candidates) {
    for (const placement of placementsForSegment(segment, labelWidth, minimumPadding, baselineOffsets)) {
      if (!placementIsClear(
        placement,
        edge,
        segment,
        collisionIndexes,
        options
      )) continue;
      return placement;
    }
  }
  return null;
}

function getMinimumPadding(edge, options) {
  return typeof options.minimumPadding === "function" ? options.minimumPadding(edge) : options.minimumPadding ?? 16;
}

function* placementsForSegment(segment, labelWidth, minimumPadding, baselineOffsets) {
  const low = Math.min(segment.start.x, segment.end.x), high = Math.max(segment.start.x, segment.end.x);
  if (high - low < labelWidth + minimumPadding) return;
  const centerX = (low + high) / 2, inset = (labelWidth + minimumPadding) / 2;
  const lowX = low + inset, highX = high - inset;
  // Keep the centre first, then try the target and source ends.
  const centers = [...new Set([centerX, segment.end.x >= segment.start.x ? highX : lowX,
    segment.end.x >= segment.start.x ? lowX : highX])];
  for (const x of centers) for (const offset of baselineOffsets) {
    const point = { x, y: segment.start.y + offset };
    yield { point, anchor: "middle", box: labelBox(point, labelWidth, "middle") };
  }
}

function getHorizontalCandidates(edge, minimumLength, order = "last") {
  const candidates = getRouteSegments(edge.points || [], edge.net)
    .filter((segment) => Math.abs(segment.start.y - segment.end.y) < 0.5)
    .map((segment, index) => ({
      ...segment,
      index,
      length: Math.abs(segment.end.x - segment.start.x)
    }))
    .filter((segment) => segment.length >= minimumLength);
  if (order === "longest") {
    return candidates.toSorted((left, right) =>
      right.length - left.length || right.index - left.index);
  }
  return candidates.toSorted((left, right) =>
    right.index - left.index || right.length - left.length);
}

function placementIsClear(
  placement,
  edge,
  supportingSegment,
  collisionIndexes,
  options
) {
  if (options.checkCollisions === false) return true;
  const box = placement.box;
  if (collisionIndexes.nodes.query(box)
    .some((node) => boxesOverlap(box, nodeBox(node)))) return false;
  if (collisionIndexes.labels.query(box)
    .some((occupied) => boxesOverlap(box, occupied.box))) return false;
  return !collisionIndexes.segments.queryBox(box).some((candidate) =>
    supportingSegment && candidate.edgeId === edge.id && sameSegment(candidate, supportingSegment)
      ? false
      : orthogonalSegmentIntersectsBox(candidate.start, candidate.end, box));
}

function labelBox(point, width, anchor) {
  const left = anchor === "start"
    ? point.x
    : anchor === "end"
      ? point.x - width
      : point.x - width / 2;
  return {
    left: left - labelSidePadding,
    right: left + width + labelSidePadding,
    top: point.y - labelAscent,
    bottom: point.y + labelDescent
  };
}

function sameSegment(left, right) {
  return left.start.x === right.start.x && left.start.y === right.start.y &&
    left.end.x === right.end.x && left.end.y === right.end.y;
}

function boxesOverlap(left, right) {
  return left.left < right.right && left.right > right.left &&
    left.top < right.bottom && left.bottom > right.top;
}
