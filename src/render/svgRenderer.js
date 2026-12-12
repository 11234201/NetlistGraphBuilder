import { segmentsConflict } from "../layout/orthogonalRouting.js";
import { getEdgeRouteSegments } from "../layout/routeSegmentIndex.js";
import { RouteSegmentIndex } from "../layout/spatialIndex.js";
import { createJunctionPathReader, getWireJunctionRadius, WIRE_JUNCTION_RADIUS } from "./wire_junction_display.js";
import { getWireElbowExtensions } from "./wire_elbow_display.js";
import { immutableSnapshot } from "../foundation/immutable_snapshot.js";
import { createDisplayScene, prepareDisplayScene } from "./display_scene.js";
import { compileSceneSpatialGeometry, restoreSceneSpatialIndex } from "./scene_spatial_index.js";
import { getScenePresentationBounds, getSchematicPaintBounds, getWirePaintBounds } from "./scene_bounds.js";
import {
  createProgressiveSvgSceneRenderPlan,
  createSvgScene,
  renderSvgScene,
  SVG_SCENE_CONTRACT,
  svgElement,
  svgText
} from "./svg_scene_renderer.js";

const MAX_WIRE_BRIDGES = 2000;

export function renderSchematicSvg(graph, options = {}) {
  return renderSvgScene(createSchematicScene(graph, options));
}

export function createSchematicRenderPlan(graph, options = {}) {
  const progressive = createProgressiveSchematicRenderPlan(graph, options);
  return {
    edges: progressive.renderEdges(0, progressive.edgeCount),
    nodes: progressive.renderNodes(0, progressive.nodeCount),
    openSvg: progressive.openSvg,
    betweenGroups: progressive.betweenGroups,
    closeSvg: progressive.closeSvg
  };
}

export function createProgressiveSchematicRenderPlan(graph, options = {}) {
  return createProgressiveSvgSceneRenderPlan(createSchematicScene(graph, options));
}

export function createSchematicScene(graph, options = {}) {
  const { data, crossingByEdge, readJunctionPath, getJunctionRadius, readNodePaintBounds, readWirePaintBounds }
    = prepareSchematicScene(graph, options);
  const edgePrimitive = edge => createEdgePrimitive(edge, crossingByEdge.get(edge.id) || [], readJunctionPath?.(edge), getJunctionRadius);
  return bindSchematicScene(data, {
    edgePrimitive, nodePrimitive: options.createNodePrimitive,
    describeNode: options.createDisplayNode && (node => ({
      ...options.createDisplayNode(node),
      ...(readNodePaintBounds && { paintBounds: readNodePaintBounds(node) }),
      readSymbolSpec: () => options.createNodePrimitive(node)
    })),
    describeWire: edge => {
      const wire = displayWire(edge, crossingByEdge.get(edge.id), edgePrimitive);
      if (readWirePaintBounds) wire.paintBounds = readWirePaintBounds(edge);
      return wire;
    }
  });
}

// Keep the graph's node, point and membership references intact so one
// postMessage(graph + scene) only clones them once. Compile geometry and
// crossing decisions here. SVG element trees remain lazy in both realms.
export function compileSchematicSceneData(graph, options) {
  const { data, crossingByEdge, readJunctionPath, getJunctionRadius, readNodePaintBounds, readWirePaintBounds }
    = prepareSchematicScene(graph, options);
  const displayNodes = data.nodes.map(node => ({
    ...options.createDisplayNode(node),
    ...(readNodePaintBounds && { paintBounds: readNodePaintBounds(node) })
  }));
  const wireItems = data.wireItems.map(wire => {
    const junctionPath = readJunctionPath?.(wire);
    const bridgeArcs = crossingByEdge.get(wire.id);
    // Raw legacy edges may carry unrelated layout, debug or imported fields.
    // Only the presentation's decisions can supply crossing paths and radii.
    return {
      id: wire.id, net: wire.net, points: wire.points, logicalEdgeIds: wire.logicalEdgeIds,
      primaryEdgeId: wire.primaryEdgeId, routeId: wire.routeId,
      label: wire.label, labelPoint: wire.labelPoint, labelAnchor: wire.labelAnchor, showLabel: wire.showLabel,
      ...(wire.paintPoints && { paintPoints: wire.paintPoints }),
      ...(wire.appearance && { appearance: wire.appearance }),
      ...(wire.arrowPoints && { arrowPoints: wire.arrowPoints }),
      ...(wire.labelHit && { labelHit: wire.labelHit }),
      ...(wire.signalSpan !== undefined && { signalSpan: wire.signalSpan }),
      ...(wire.selectionNet !== undefined && { selectionNet: wire.selectionNet }),
      ...(wire.routeSelectionNet !== undefined && { routeSelectionNet: wire.routeSelectionNet }),
      ...(wire.routeEdgeIds && { routeEdgeIds: wire.routeEdgeIds }),
      ...(wire.sharedEdgeIds && { sharedEdgeIds: wire.sharedEdgeIds }),
      ...(readWirePaintBounds && { paintBounds: readWirePaintBounds(wire) }),
      ...(bridgeArcs && { bridgeArcs }),
      ...(junctionPath != null && { junctionPath }),
      ...(wire.junctions?.length && { junctions: wire.junctions,
        junctionRadii: wire.junctions.map(point => getJunctionRadius(wire, point)) })
    };
  });
  const spatialGeometry = compileSceneSpatialGeometry({ nodes: displayNodes, wireItems });
  return { ...data, wireItems, displayNodes, spatialGeometry };
}

export function restoreSchematicScene(data, nodePrimitive) {
  const edgePrimitive = edge => createEdgePrimitive(edge, edge.bridgeArcs || [], edge.junctionPath,
    (wire, point, index) => wire.junctionRadii[index]);
  return bindSchematicScene({ ...data, background: immutableSnapshot(data.background) }, {
    edgePrimitive, nodePrimitive,
    describeNode: (node, index) => ({ ...data.displayNodes[index], readSymbolSpec: () => nodePrimitive(node) }),
    describeWire: edge => ({ ...displayWire(edge, edge.bridgeArcs, edgePrimitive), paintBounds: edge.paintBounds })
  });
}

function prepareSchematicScene(graph, options) {
  if (typeof options.createNodePrimitive !== "function") {
    throw new Error("Schematic scene requires a node presentation");
  }
  const wireItems = createWireRenderItems(graph, options.createWireAppearance, options.createWireRoutePresentation);
  const showJunctions = options.wireCrossingStyle === "junctions";
  const readJunctionPath = showJunctions ? createJunctionPathReader(wireItems) : null;
  const getJunctionRadius = readJunctionPath?.radiusFor ||
    (showJunctions && !readJunctionPath ? () => WIRE_JUNCTION_RADIUS : getWireJunctionRadius);
  const crossingByEdge = options.wireBridges === false || readJunctionPath ? new Map() : findWireCrossings(wireItems);
  const worldBounds = options.useWorldBounds === true;
  const nodeBounds = worldBounds && options.getNodePaintBounds ? new WeakMap() : null;
  const wireBounds = worldBounds ? new WeakMap() : null;
  const readNodePaintBounds = nodeBounds && (node => {
    let bounds = nodeBounds.get(node);
    if (!bounds) { bounds = options.getNodePaintBounds(node); nodeBounds.set(node, bounds); }
    return bounds;
  });
  const readWirePaintBounds = wireBounds && (wire => {
    let bounds = wireBounds.get(wire);
    if (!bounds) { bounds = getWirePaintBounds(wire); wireBounds.set(wire, bounds); }
    return bounds;
  });
  const bounds = worldBounds
    ? getSchematicPaintBounds(graph, wireItems, { ...options, getNodePaintBounds: readNodePaintBounds || undefined, readWirePaintBounds })
    : getScenePresentationBounds({ width: graph.width || 640, height: graph.height || 420 });
  const ariaLabel = `${String(graph.moduleDisplayName || "Diagram")} schematic`;
  const data = { bounds, ariaLabel, domainId: options.domainId, layoutProvider: graph.layoutProvider,
    background: options.background, wireCrossingStyle: options.wireCrossingStyle, nodes: graph.nodes, wireItems };
  return { data, crossingByEdge, readJunctionPath, getJunctionRadius, readNodePaintBounds, readWirePaintBounds };
}

function bindSchematicScene(data, { nodePrimitive, edgePrimitive, describeNode, describeWire }) {
  const { bounds, ariaLabel, background, layoutProvider, nodes, wireItems, spatialGeometry } = data;
  let display = describeNode && { ...data, describeWire, describeNode };
  let displayScene;
  function install(scene) {
    if (displayScene) return displayScene;
    if (spatialGeometry) restoreSceneSpatialIndex(scene, spatialGeometry);
    displayScene = scene;
    // Drop the input descriptors once the frozen records own their fields.
    display = null;
    return scene;
  }
  function* prepareDisplay() {
    if (displayScene) return displayScene;
    return install(yield* prepareDisplayScene(display));
  }
  return createSvgScene({
    kind: SVG_SCENE_CONTRACT,
    bounds, ariaLabel, ...(background?.length && { background }),
    compositedOverview: layoutProvider === "native-layered",
    edgeCount: wireItems.length,
    nodeCount: nodes.length,
    readEdges: (start, end) => renderRange(wireItems, start, end, edgePrimitive),
    readNodes: (start, end) => renderRange(nodes, start, end, nodePrimitive),
    ...(display && { readDisplayScene: () => displayScene ?? install(createDisplayScene(display)) }),
    ...(spatialGeometry && { prepareDisplayScene: prepareDisplay })
  });
}

function displayWire(edge, bridgeArcs, readPrimitive) {
  const appearance = edge.appearance || {};
  return { id: edge.id, points: edge.points, paintPoints: edge.paintPoints, net: edge.net,
    selectionNet: edge.selectionNet, routeSelectionNet: edge.routeSelectionNet,
    logicalEdgeIds: edge.logicalEdgeIds, primaryEdgeId: edge.primaryEdgeId, sharedEdgeIds: edge.sharedEdgeIds,
    label: edge.label, labelPoint: edge.labelPoint, labelAnchor: edge.labelAnchor, showLabel: edge.showLabel !== false,
    strokeWidth: appearance.strokeWidth, className: appearance.className, busWidth: appearance.attributes?.["data-bus-width"],
    signalSpan: edge.signalSpan, arrowPoints: edge.arrowPoints, junctionPoints: edge.junctions,
    bridgeArcs, readPaintSpec: () => readPrimitive(edge) };
}

function createWireRenderItems(graph, createAppearance, createRoutePresentation) {
  const appearance = wire => typeof createAppearance === "function" ? createAppearance(wire) : wire.appearance;
  if (!Array.isArray(graph.wireRoutes) || graph.wireRoutes.length === 0) return typeof createAppearance !== "function"
    ? graph.edges || [] : (graph.edges || []).map(edge => ({ ...edge, appearance: appearance(edge) }));
  return graph.wireRoutes.flatMap((route) => {
    const wireAppearance = appearance(route);
    const presentation = createRoutePresentation?.(route, wireAppearance);
    const segments = route.segments || [];
    const elbows = getWireElbowExtensions(segments, wireAppearance?.strokeWidth);
    return segments.map((segment, index) => {
      const points = [segment.start, segment.end];
      const elbow = elbows?.get(segment);
      const logicalEdgeIds = (route.segmentHitMembership && segment.logicalEdgeIds) || route.logicalEdgeIds || segment.logicalEdgeIds || [];
      const selection = presentation?.readSegment(logicalEdgeIds, index);
      return {
        id: segment.id || `${route.id}:${index}`,
        points,
        ...(elbow ? { paintPoints: [elbow.before, ...points, elbow.after].filter(Boolean) } : {}),
        net: selection?.displayNet ?? route.net,
        selectionNet: selection?.net,
        signalSpan: selection?.signalSpan,
        routeSelectionNet: selection?.routeSelectionNet ?? presentation?.net,
        ...(selection?.labelHit && { labelHit: selection.labelHit }),
        sharedEdgeIds: selection && logicalEdgeIds.length > 1 ? logicalEdgeIds : undefined,
        label: selection?.label ?? (index === 0 ? route.label : ""),
        labelPoint: selection?.labelPoint || route.labelPoint || midpoint(segment.start, segment.end),
        labelAnchor: selection?.labelAnchor || route.labelAnchor || "middle",
        showLabel: selection?.showLabel ?? (index === 0 && route.showLabel !== false),
        logicalEdgeIds,
        routeEdgeIds: route.segmentHitMembership && index === 0 ? route.logicalEdgeIds : undefined,
        primaryEdgeId: selection ? logicalEdgeIds[0] : route.logicalEdgeIds?.[0],
        routeId: route.id,
        physicalOwner: route.netGroupKey,
        appearance: selection?.appearance ?? wireAppearance,
        junctions: index === 0 ? route.junctions || [] : []
      };
    });
  });
}

function renderRange(items, start, end, renderItem) {
  const first = Math.max(0, Math.floor(Number(start) || 0));
  const last = Math.min(items.length, Math.max(first, Math.floor(Number(end) || 0)));
  const rendered = [];
  for (let index = first; index < last; index += 1) rendered.push(renderItem(items[index]));
  return rendered;
}

function createEdgePrimitive(edge, crossings, junctionPath, getJunctionRadius) {
  const path = wirePath(edge.points);
  const paintPath = junctionPath ?? (edge.paintPoints ? wirePath(edge.paintPoints) : path);
  const logicalEdgeIds = edge.logicalEdgeIds || [edge.id];
  const appearance = edge.appearance || {};
  const children = [
    ...(appearance.ariaLabel ? [svgElement("title", {}, [svgText(appearance.ariaLabel)])] : []),
    svgElement("path", { class: "wire-hit-area", d: path, "pointer-events": "stroke" }),
    svgElement("path", { class: "wire", d: paintPath, ...(edge.paintPoints ? { "pointer-events": "none" } : {}) }),
    ...crossings.flatMap(createWireBridgePrimitives),
    ...(edge.junctions || []).map((point, index) => svgElement("circle", {
      class: "wire-junction", cx: round(point.x), cy: round(point.y), r: getJunctionRadius(edge, point, index),
      "data-wire-hit-net": edge.routeSelectionNet
    }))
  ];
  if (edge.showLabel !== false && edge.labelPoint) {
    children.push(svgElement("text", {
      class: "wire-label",
      x: round(edge.labelPoint.x),
      y: round(edge.labelPoint.y),
      "data-wire-hit-net": edge.labelHit?.net ?? edge.routeSelectionNet,
      "data-wire-hit-edge-id": edge.labelHit?.edgeId,
      "text-anchor": edge.labelAnchor || "start"
    }, [svgText(edge.label)]));
  }
  return svgElement("g", {
    class: appearance.className ? `edge ${appearance.className}` : "edge",
    "data-edge-id": edge.primaryEdgeId || logicalEdgeIds[0] || edge.id,
    "data-route-edge-ids": edge.routeEdgeIds?.join(","),
    "data-edge-ids": logicalEdgeIds.join(","),
    "data-shared-edge-ids": edge.sharedEdgeIds ? JSON.stringify(edge.sharedEdgeIds) : undefined,
    "data-wire-route-id": edge.routeId || "",
    "data-net": edge.selectionNet ?? edge.net,
    ...(appearance.attributes || {}),
    ...(appearance.ariaLabel ? { "aria-label": appearance.ariaLabel, role: "img" } : {}),
    ...(Number.isFinite(appearance.strokeWidth) && appearance.strokeWidth > 0
      ? { style: `--wire-width:${appearance.strokeWidth}px` } : {})
  }, children);
}

function wirePath(points) {
  return points.map((point, index) => `${index === 0 ? "M" : "L"} ${round(point.x)} ${round(point.y)}`).join(" ");
}

function midpoint(start, end) {
  return {
    x: (Number(start?.x) + Number(end?.x)) / 2,
    y: (Number(start?.y) + Number(end?.y)) / 2 - 6
  };
}

function createWireBridgePrimitives(crossing) {
  const radius = 5;
  const x = round(crossing.x);
  const y = round(crossing.y);
  const d = `M ${x - radius} ${y} Q ${x} ${y - radius} ${x + radius} ${y}`;
  return [
    svgElement("path", { class: "wire-bridge-cutout", d }),
    svgElement("path", { class: "wire-bridge", d })
  ];
}

function findWireCrossings(edges) {
  const crossings = new Map();
  const segmentIndex = new RouteSegmentIndex();
  let bridgeCount = 0;
  for (const edge of edges) {
    for (const segment of getEdgeRouteSegments(edge)) {
      if (!segment.orientation) continue;
      for (const existing of segmentIndex.querySegment(segment)) {
        if (existing.orientation === segment.orientation || existing.edgeId === edge.id || existing.net === edge.net || !segmentsConflict(existing, segment)) continue;
        const horizontal = segment.orientation === "horizontal" ? segment : existing;
        const vertical = segment.orientation === "vertical" ? segment : existing;
        addCrossing(crossings, horizontal.edgeId, { x: vertical.start.x, y: horizontal.start.y });
        bridgeCount += 1;
        if (bridgeCount > MAX_WIRE_BRIDGES) return new Map();
      }
      segmentIndex.push(segment);
    }
  }
  return crossings;
}

function addCrossing(crossings, edgeId, crossing) {
  if (!crossings.has(edgeId)) crossings.set(edgeId, []);
  crossings.get(edgeId).push(crossing);
}

function round(value) {
  return Math.round(value * 10) / 10;
}
