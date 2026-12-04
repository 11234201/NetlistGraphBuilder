import { applyPositionedOverrides } from "../layout/positionedRouting.js";

// Rebuild a manually adjusted view from its immutable automatic layout. This
// use case has no provider, DOM, history or persistence dependency.
export function buildAdjustedView(autoGraph, { layoutPolicy, nodePositions, nodeSizes, createScene,
  applyOverrides = applyPositionedOverrides }) {
  const graph = applyOverrides(autoGraph, { layoutPolicy, nodePositions, nodeSizes });
  return { graph, scene: createScene(graph) };
}
