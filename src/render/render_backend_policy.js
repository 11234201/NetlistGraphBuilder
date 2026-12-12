export const RENDERER_PREFERENCES = Object.freeze(["auto", "svg", "canvas"]);

const autoPolicy = Object.freeze({ includeScopedViews: false, nodeLimit: 2000, segmentLimit: 15000 });
const scopedViews = new Set(["focused", "cross-hierarchy-path", "provider-path"]);

export function resolveRenderBackend(graph, preference = "auto", canvasSupported = true) {
  if (!canvasSupported || !graph || graph.layoutProvider === "simple-layered" || graph.view?.mode === "search-first") {
    return "svg";
  }
  if (preference === "canvas" || preference === "svg") return preference;
  return selectAutoRenderBackend(graph, autoPolicy);
}

// Use the projected workspace, including boundaries, joins and physical routes.
// In particular, a local Show Path can be a Whole graph with no view metadata.
export function selectAutoRenderBackend(graph, { includeScopedViews, nodeLimit, segmentLimit }) {
  const mode = graph.view?.mode ?? "whole";
  if (mode !== "whole" && !scopedViews.has(mode)) return "svg";
  if (!includeScopedViews && (mode !== "whole" || graph.path)) return "svg";
  if (graph.nodes.length > nodeLimit) return "canvas";
  let segmentCount = 0;
  if (graph.wireRoutes?.length) {
    for (const route of graph.wireRoutes) {
      segmentCount += route.segments?.length || 0;
      if (segmentCount > segmentLimit) return "canvas";
    }
  } else {
    for (const edge of graph.edges) {
      segmentCount += Math.max(0, (edge.points?.length || 0) - 1);
      if (segmentCount > segmentLimit) return "canvas";
    }
  }
  return "svg";
}
