import {
  createProgressiveSchematicRenderPlan as createGenericProgressivePlan,
  createSchematicRenderPlan as createGenericRenderPlan,
  createSchematicScene
} from "../../render/svgRenderer.js";
import { renderSvgScene } from "../../render/svg_scene_renderer.js";
import { createHierarchyGroupOverlay } from "../../render/hierarchy_group_overlay.js";
import { createNetlistNodePrimitive } from "./netlist_scene_presentation.js";
import { createNetlistDisplayNode } from "./netlist_display_geometry.js";
import { normalizeNetlistPresentationPolicy, resolveNetlistWireCrossingStyle } from "./netlist_presentation_policy.js";

export function createNetlistScene(graph, options = {}) {
  return createSchematicScene(graph, sceneOptions(graph, options));
}

function sceneOptions(graph, options) {
  const presentationPolicy = normalizeNetlistPresentationPolicy(options.presentationPolicy);
  const createWireAppearance = createWireAppearanceReader(graph);
  const createWireRoutePresentation = graph.view?.mode === "hierarchy-overview"
    ? createOverviewRoutePresentationReader(graph, createWireAppearance) : createSourceBusPresentationReader(graph);
  return {
    ...options,
    domainId: "netlist",
    ...(graph.view?.mode === "cross-hierarchy-path" && {
      background: createHierarchyGroupOverlay(graph.nodes, graph.edges, graph.hierarchyRootModuleName || graph.moduleName)
    }),
    wireCrossingStyle: resolveNetlistWireCrossingStyle(graph),
    createWireAppearance,
    createWireRoutePresentation,
    createNodePrimitive: (node) => createNetlistNodePrimitive(node, presentationPolicy),
    createDisplayNode: createNetlistDisplayNode
  };
}

function createOverviewRoutePresentationReader(graph, readAppearance) {
  const byId = new Map(graph.edges.map(edge => [String(edge.id), edge]));
  return (route, appearance) => {
    if (!route.segmentHitMembership || !(route.logicalEdgeIds?.length > 1)) return null;
    const labeled = new Set();
    const branches = new Set(route.segments.filter(segment => segment.logicalEdgeIds?.length === 1)
      .map(segment => segment.logicalEdgeIds[0]));
    return {
      readSegment(ids, index) {
        const edge = ids.length === 1 ? byId.get(ids[0]) : null;
        const net = edge?.net || route.net;
        // A shared segment has no unique destination. Its default hit opens
        // the deterministic representative, and its membership paints every
        // corresponding selection.
        const showLabel = edge ? !labeled.has(edge.id) && edge.showLabel !== false
          : index === 0 && !branches.has(route.net) && route.showLabel !== false;
        if (edge) labeled.add(edge.id);
        const label = edge?.label || route.label;
        const labelPoint = edge?.labelPoint || route.labelPoint;
        const labelAnchor = edge?.labelAnchor || route.labelAnchor;
        return { net, displayNet: net, routeSelectionNet: net, label, labelPoint, labelAnchor, showLabel,
          appearance: ids.length === route.logicalEdgeIds.length ? appearance : readAppearance?.({ logicalEdgeIds: ids, net, label }) };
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
    const label = source.label || net;
    const width = appearance?.attributes?.["data-bus-width"];
    return {
      net,
      readSegment(ids) {
        const member = ids.length === 1 ? byId.get(ids[0]) : null;
        if (ids.length === 0 || !ids.every(matchesCarrier)) return null;
        const segmentNet = member?.net || net || route.net;
        const segmentLabel = member?.connectionLabel || member?.label || (member ? segmentNet : label);
        const segmentAppearance = width ? { ...appearance, ariaLabel: `${segmentLabel}; ${width}-bit bus` } : appearance;
        return { net: segmentNet, displayNet: segmentNet, appearance: segmentAppearance, signalSpan: member?.signalSpan };
      }
    };
  };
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
  }
  return resolved;
}
