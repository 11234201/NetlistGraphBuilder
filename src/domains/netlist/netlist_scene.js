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
    createNodePrimitive: (node) => createNetlistNodePrimitive(node, presentationPolicy)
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
  // Existing Simple/legacy render-plan entry points are part of the frozen
  // compatibility surface. Active providers share the scene's symbol policy.
  if (!["native-layered", "elk-layered"].includes(graph?.layoutProvider)) {
    resolved.createNodePrimitive = createNetlistNodePrimitive;
  }
  return resolved;
}
