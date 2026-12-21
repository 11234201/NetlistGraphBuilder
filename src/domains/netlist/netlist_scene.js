import {
  compileSchematicSceneData,
  createProgressiveSchematicRenderPlan as createGenericProgressivePlan,
  createSchematicRenderPlan as createGenericRenderPlan,
  createSchematicScene,
  restoreSchematicScene
} from "../../render/svgRenderer.js";
import { renderSvgScene } from "../../render/svg_scene_renderer.js";
import { createHierarchyGroupOverlay } from "../../render/hierarchy_group_overlay.js";
import { createNetlistNodePrimitive } from "./netlist_scene_presentation.js";
import { createNetlistDisplayNode } from "./netlist_display_geometry.js";
import { getNetlistNodePaintBounds } from "./netlist_paint_bounds.js";
import { normalizeNetlistPresentationPolicy, resolveNetlistWireCrossingStyle } from "./netlist_presentation_policy.js";

const LEGACY_SYMBOL_POLICY = Object.freeze({ gateSymbolMode: "rectangle" });
const SCENE_DATA_KIND = "netlist-scene-data.v1";

export function createNetlistScene(graph, options = {}) {
  return createSchematicScene(graph, sceneOptions(graph, options));
}

export function compileNetlistSceneData(graph, options = {}) {
  const resolved = sceneOptions(graph, options);
  return { kind: SCENE_DATA_KIND, presentationPolicy: resolved.presentationPolicy,
    ...compileSchematicSceneData(graph, resolved) };
}

export function restoreNetlistScene(data) {
  if (data?.kind !== SCENE_DATA_KIND || data.domainId !== "netlist" ||
      !Array.isArray(data.nodes) || !Array.isArray(data.displayNodes) || data.nodes.length !== data.displayNodes.length ||
      !Array.isArray(data.wireItems) || !(data.spatialGeometry?.grids instanceof Map)) {
    throw Object.assign(new TypeError("Invalid Netlist scene data"), { code: "render.netlist-scene-data-invalid" });
  }
  const policy = normalizeNetlistPresentationPolicy(data.presentationPolicy);
  return restoreSchematicScene(data, node => createNetlistNodePrimitive(node, policy));
}

function sceneOptions(graph, options) {
  const presentationPolicy = normalizeNetlistPresentationPolicy(options.presentationPolicy);
  const createWireAppearance = createWireAppearanceReader(graph);
  const createWireRoutePresentation = graph.view?.mode === "hierarchy-overview"
    ? createOverviewRoutePresentationReader(graph, createWireAppearance) : createSourceBusPresentationReader(graph);
  return {
    ...options,
    presentationPolicy,
    useWorldBounds: options.useWorldBounds !== false,
    domainId: "netlist",
    ...(graph.view?.mode === "cross-hierarchy-path" && {
      background: createHierarchyGroupOverlay(graph.nodes, graph.edges, graph.hierarchyRootModuleName || graph.moduleName)
    }),
    wireCrossingStyle: resolveNetlistWireCrossingStyle(graph),
    createWireAppearance,
    createWireRoutePresentation,
    createNodePrimitive: (node) => createNetlistNodePrimitive(node, presentationPolicy),
    getNodePaintBounds: node => getNetlistNodePaintBounds(node, presentationPolicy),
    createDisplayNode: createNetlistDisplayNode
  };
}

function createOverviewRoutePresentationReader(graph, readAppearance) {
  const byId = new Map(graph.edges.map(edge => [String(edge.id), edge]));
  const inputBuses = new Map(graph.nodes.filter(node => node.kind === "input" && node.busWidth > 1)
    .map(node => [node.id, node]));
  return (route, appearance) => {
    if (!route.segmentHitMembership || !(route.logicalEdgeIds?.length > 1)) return null;
    const bus = inputBuses.get(route.sourceNodeId);
    const labeled = new Set();
    const branches = new Set(route.segments.filter(segment => segment.logicalEdgeIds?.length === 1)
      .map(segment => segment.logicalEdgeIds[0]));
    return {
      readSegment(ids, index) {
        const edge = ids.length === 1 ? byId.get(ids[0]) : null;
        const net = byId.get(ids[0])?.net || route.net;
        // A shared segment has no unique destination. Its default hit opens
        // the deterministic representative, and its membership paints every
        // corresponding selection.
        const showLabel = edge ? !labeled.has(edge.id) && edge.showLabel !== false
          : index === 0 && !branches.has(route.net) && route.showLabel !== false;
        if (edge) labeled.add(edge.id);
        const label = edge?.label || bus?.label || route.label;
        const labelPoint = edge?.labelPoint || route.labelPoint;
        const labelAnchor = edge?.labelAnchor || route.labelAnchor;
        // The common track leaves the declared bus. Each exclusive branch
        // has its own width, including a scalar tap on a wide route.
        const segment = !bus && ids.length === route.logicalEdgeIds.length ? appearance
          : readAppearance?.({ logicalEdgeIds: ids, net, label, busWidth: edge ? edge.busWidth : bus?.busWidth });
        return { net, displayNet: net, routeSelectionNet: net, label, labelPoint, labelAnchor, showLabel,
          appearance: segment ?? {} };
      }
    };
  };
}

function createSourceBusPresentationReader(graph) {
  if (!(graph.edges || []).some(edge => edge.sourceBusNet || edge.sharedAliasCarrier)) return undefined;
  const byId = new Map(graph.edges.map(edge => [String(edge.id), edge]));
  return (route, appearance) => {
    if (!route.segmentHitMembership || route.treeFallback || !route.logicalEdgeIds?.length) return null;
    const source = byId.get(route.logicalEdgeIds[0]);
    const net = source?.sourceBusNet;
    const sharedAliasCarrier = source?.sharedAliasCarrier;
    const matchesCarrier = id => {
      const edge = byId.get(id);
      return sharedAliasCarrier ? edge?.sharedAliasCarrier && edge.routingNet === source.routingNet
        : edge?.sourceBusNet === net;
    };
    if ((!net && !sharedAliasCarrier) || !route.logicalEdgeIds.every(matchesCarrier)) return null;
    const label = readCarrierLabel(route, byId, net);
    const width = appearance?.attributes?.["data-bus-width"];
    return {
      net,
      readSegment(ids, index) {
        const member = ids.length === 1 ? byId.get(ids[0]) : null;
        if (ids.length === 0 || !ids.every(matchesCarrier)) return null;
        const segmentNet = member?.net || net || route.net;
        const segmentLabel = member?.connectionLabel || member?.label || (member ? segmentNet : route.label || segmentNet);
        const segmentAppearance = width ? { ...appearance, ariaLabel: `${segmentLabel}; ${width}-bit bus` } : appearance;
        const showLabel = label?.index === index;
        return { net: segmentNet, displayNet: segmentNet, appearance: segmentAppearance, signalSpan: member?.signalSpan,
          showLabel, ...(showLabel && { label: route.label, labelHit: label.hit }) };
      }
    };
  };
}

function readCarrierLabel(route, byId, sourceNet) {
  if (route.showLabel === false || !route.label) return null;
  const edgeId = route.logicalEdgeIds.find(id => {
    const edge = byId.get(id);
    return edge?.net === route.net && edge.label === route.label && edge.showLabel !== false;
  });
  if (!edgeId) return { index: 0 };
  const edge = byId.get(edgeId);
  // Whole-width carrier labels describe the source. Split branches keep the
  // destination range used when laying out the label.
  const net = edge.connectionLabel !== undefined ? sourceNet || edge.net : edge.net;
  return { index: closestLabelSegment(route, edgeId, net === edge.net), hit: { net, edgeId } };
}

function closestLabelSegment(route, edgeId, preferExclusive) {
  const point = route.labelPoint;
  let bestIndex = 0, bestDistance = Infinity, bestExclusive = false;
  for (const [index, segment] of route.segments.entries()) {
    const ids = segment.logicalEdgeIds;
    if (!ids?.includes(edgeId)) continue;
    const exclusive = preferExclusive && ids.length === 1;
    const { start, end } = segment;
    const distance = point ? axisDistance(point.x, start.x, end.x) + axisDistance(point.y, start.y, end.y) : 0;
    if (distance > bestDistance || (distance === bestDistance && (!exclusive || bestExclusive))) continue;
    bestIndex = index;
    bestExclusive = exclusive;
    bestDistance = distance;
  }
  return bestIndex;
}

function axisDistance(position, start, end) {
  return Math.max(Math.min(start, end) - position, position - Math.max(start, end), 0);
}

function createWireAppearanceReader(graph) {
  if (!(graph.edges || []).some(edge => edge.overviewSummary || (edge.busWidth ?? edge.signalSpan?.width) > 1)) return undefined;
  const byId = new Map((graph.edges || []).map(edge => [String(edge.id), edge]));
  return wire => {
    const members = wire.logicalEdgeIds ? wire.logicalEdgeIds.map(id => byId.get(String(id))) : [wire];
    const widths = new Set(members.map(edge => {
      const width = edge?.busWidth ?? edge?.signalSpan?.width;
      return Number.isSafeInteger(width) && width > 0 ? width : null;
    }));
    const width = Number.isSafeInteger(wire.busWidth) && wire.busWidth > 0 ? wire.busWidth
      : widths.size === 1 ? widths.values().next().value : null;
    const glue = members.length > 0 && members.every(edge => edge?.overviewSummary?.kind === "glue");
    if (!(width > 1)) return glue ? { className: "overview-glue" } : null;
    const label = String(wire.label || members.find(edge => edge?.label)?.label || wire.net || "Bus");
    return { className: glue ? "bus-wire overview-glue" : "bus-wire", strokeWidth: 3,
      ariaLabel: `${label}; ${width}-bit bus`, attributes: { "data-bus-width": width } };
  };
}

export function renderSchematicSvg(graph, options = {}) {
  return renderSvgScene(createNetlistScene(graph, options));
}

export function createSchematicRenderPlan(graph, options = {}) {
  return createGenericRenderPlan(graph, planOptions(graph, options));
}

export function createProgressiveSchematicRenderPlan(graph, options = {}) {
  return createGenericProgressivePlan(graph, planOptions(graph, options));
}

function planOptions(graph, options) {
  const resolved = sceneOptions(graph, options);
  // Old geometry without an active provider retains its compatibility symbols.
  // Active providers share the scene's symbol policy.
  if (!["native-layered", "elk-layered"].includes(graph?.layoutProvider)) {
    resolved.createNodePrimitive = createNetlistNodePrimitive;
    resolved.getNodePaintBounds = node => getNetlistNodePaintBounds(node, LEGACY_SYMBOL_POLICY);
  }
  return resolved;
}
