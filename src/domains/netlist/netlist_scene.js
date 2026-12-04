import {
  createProgressiveSchematicRenderPlan as createGenericProgressivePlan,
  createSchematicRenderPlan as createGenericRenderPlan,
  createSchematicScene
} from "../../render/svgRenderer.js";
import { renderSvgScene } from "../../render/svg_scene_renderer.js";
import { createNetlistNodePrimitive } from "./netlist_scene_presentation.js";
import { normalizeNetlistPresentationPolicy, resolveNetlistWireCrossingStyle } from "./netlist_presentation_policy.js";

export function createNetlistScene(graph, options = {}) {
  return createSchematicScene(graph, sceneOptions(graph, options));
}

function sceneOptions(graph, options) {
  const presentationPolicy = normalizeNetlistPresentationPolicy(options.presentationPolicy);
  return {
    ...options,
    wireCrossingStyle: resolveNetlistWireCrossingStyle(graph),
    createWireAppearance: createWireAppearanceReader(graph),
    createNodePrimitive: (node) => createNetlistNodePrimitive(node, presentationPolicy)
  };
}

function createWireAppearanceReader(graph) {
  if (!(graph.edges || []).some(edge => (edge.busWidth ?? edge.signalSpan?.width) > 1)) return undefined;
  const byId = new Map((graph.edges || []).map(edge => [String(edge.id), edge]));
  return wire => {
    const members = wire.logicalEdgeIds ? wire.logicalEdgeIds.map(id => byId.get(String(id))) : [wire];
    const widths = new Set(members.map(edge => {
      const width = edge?.busWidth ?? edge?.signalSpan?.width;
      return Number.isSafeInteger(width) && width > 0 ? width : null;
    }));
    const width = Number.isSafeInteger(wire.busWidth) && wire.busWidth > 0 ? wire.busWidth
      : widths.size === 1 ? widths.values().next().value : null;
    if (!(width > 1)) return null;
    const label = String(wire.label || members.find(edge => edge?.label)?.label || wire.net || "Bus");
    return { className: "bus-wire", strokeWidth: 3,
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
