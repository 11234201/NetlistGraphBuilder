import { createNetlistScene } from "./netlist_scene.js";

// Before v14 an output bus box always included isolated undriven bits.
// The ID can survive with different members. Keep its explicit location,
// but use the new measured size before routing and in the committed state.
export function compatibleGoldenSizes(autoGraph, sizes, savedProjectionVersion) {
  if (!sizes?.size || !(savedProjectionVersion < 14) || !autoGraph.hiddenOutputBits) return sizes;
  let result = sizes;
  for (const node of autoGraph.nodes) {
    if (!node.outputCoverage || !node.logicalNodeIds?.length || !sizes.has(node.id)) continue;
    if (result === sizes) result = new Map(sizes);
    result.delete(node.id);
  }
  return result;
}

// Old Golden files have no provider identity. Use the current provider's
// validated result instead of guessing which retired engine made the file.
export function prepareGoldenWorkspace(workspace, presentationPolicy) {
  if (workspace.graph.layoutStatus !== "unroutable") return workspace;
  const graph = workspace.graph;
  const recovery = {
    provider: graph.layoutProvider,
    violationCount: graph.validationMetrics?.total || graph.layoutDiagnostics?.length || 0,
    violationCodes: [...new Set((graph.layoutDiagnostics || []).slice(0, 16).map(entry => entry.code))]
  };
  if (workspace.autoGraph.layoutStatus !== "routed") {
    throw Object.assign(new Error("Saved Golden geometry and the automatic layout could not be routed"), {
      code: "GOLDEN_GEOMETRY_INCOMPATIBLE", diagnostic: recovery
    });
  }
  return {
    ...workspace,
    graph: workspace.autoGraph,
    scene: createNetlistScene(workspace.autoGraph, { presentationPolicy }),
    goldenGeometryRecovery: recovery
  };
}
