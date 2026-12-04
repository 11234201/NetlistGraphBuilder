import { createNetlistScene } from "./netlist_scene.js";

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
