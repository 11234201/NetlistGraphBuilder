export const RENDERER_PREFERENCES = Object.freeze(["auto", "svg", "canvas"]);

const canvasNodeThreshold = 2000;
const canvasWireSegmentThreshold = 15000;

export function resolveRenderBackend(graph, preference = "auto", canvasSupported = true) {
  if (!canvasSupported || !graph || graph.layoutProvider === "simple-layered" || graph.view?.mode === "search-first") {
    return "svg";
  }
  if (preference === "canvas" || preference === "svg") return preference;
  if ((graph.view?.mode || "whole") !== "whole" || graph.path) return "svg";
  if (graph.nodes.length > canvasNodeThreshold) return "canvas";
  let segmentCount = 0;
  if (graph.wireRoutes?.length) {
    for (const route of graph.wireRoutes) {
      segmentCount += route.segments?.length || 0;
      if (segmentCount > canvasWireSegmentThreshold) return "canvas";
    }
  } else {
    for (const edge of graph.edges) {
      segmentCount += Math.max(0, (edge.points?.length || 0) - 1);
      if (segmentCount > canvasWireSegmentThreshold) return "canvas";
    }
  }
  return "svg";
}
