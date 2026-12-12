import { normalizeLayoutPolicy } from "../layout/layoutPolicy.js";
import { shiftWireRoutes } from "../layout/wireRoutes.js";
import { MEASURED_GRAPH_CONTRACT } from "../contracts/measured_graph.js";
import { placeNetlistBusJoins } from "../domains/netlist/netlist_bus_adapter_placement.js";
import { getGraphBounds, normalizeWorldBounds } from "../foundation/world_bounds.js";
import { computeWorldBoundsWithRoutes } from "../layout/nodeGeometry.js";
import { notifyLayoutProgress } from "../layout/anchor_layered/progress.js";

export function layoutWorkspaceGraph(graph, options) {
  const layoutResult = layoutWorkspaceGraphAutomatically(graph, options);
  const finalize = (autoGraph) => ({
      autoGraph,
      graph: applyWorkspaceOverrides(autoGraph, {
        legacyJoinPlacement: options.legacyJoinPlacement === true,
        layoutPolicy: options.layoutPolicy,
        nodePositions: options.nodePositions,
        nodeSizes: options.nodeSizes
      })
    });
  return isPromise(layoutResult) ? layoutResult.then(finalize) : finalize(layoutResult);
}

export function layoutWorkspaceGraphAutomatically(graph, options) {
  const provider = options.layoutProvider;
  const layout = graph?.contract === MEASURED_GRAPH_CONTRACT
    ? provider.layoutMeasured.bind(provider) : provider.layout.bind(provider);
  const layoutResult = layout(graph, {
    layoutPolicy: options.layoutPolicy,
    signal: options.signal,
    onProgress: options.onProgress,
    nativeLayered: options.nativeLayered,
    jobId: options.jobId
  });
  const finalize = (providerGraph) => {
    if (options.signal?.aborted) throw Object.assign(new Error("Workspace request was cancelled"), { name: "AbortError" });
    notifyLayoutProgress(options.onProgress, { phase: "layout.joins", detail: "Placing bus joins" });
    const positioned = addWorkspaceHeadroom(providerGraph, options.layoutPolicy);
    if (!positioned) return positioned;
    // Keep the derived automatic artifact's strategy across later frame commits.
    // Rebuild this provenance from the request; provider metadata is untrusted.
    const { legacyJoinPlacement: ignored, ...automatic } = positioned;
    if (options.legacyJoinPlacement === true) automatic.legacyJoinPlacement = true;
    return placeNetlistBusJoins(automatic, { initial: true, layoutPolicy: options.layoutPolicy,
      legacyJoinPlacement: options.legacyJoinPlacement === true, signal: options.signal });
  };
  return isPromise(layoutResult) ? layoutResult.then(finalize) : finalize(layoutResult);
}

export function addWorkspaceHeadroom(graph, layoutPolicy) {
  const topPadding = normalizeLayoutPolicy(layoutPolicy).spacing.topPadding;
  if (!graph) return graph;
  if (Object.hasOwn(graph, "bounds")) getGraphBounds(graph);
  const sourceBounds = computeWorldBoundsWithRoutes(graph.nodes, graph.edges, graph.wireRoutes);
  const bounds = normalizeWorldBounds({ ...sourceBounds, y: sourceBounds.y + topPadding });
  // Provider width/height have the old zero-origin extent semantics. Preserve
  // that reference separately from the tight signed world envelope.
  const previousLegacy = graph.legacyViewportBounds || { width: graph.width ?? sourceBounds.width,
    height: graph.height ?? sourceBounds.height };
  const legacyViewportBounds = normalizeWorldBounds({ x: 0, y: 0,
    width: Number(previousLegacy.width), height: Number(previousLegacy.height) + topPadding });
  const metadata = { bounds, width: bounds.width, height: bounds.height, legacyViewportBounds,
    legacyViewportTranslation: graph.legacyViewportTranslation || { x: 0, y: 0 } };
  if (topPadding === 0) return { ...graph, ...metadata };
  return {
    ...graph,
    ...metadata,
    nodes: graph.nodes.map((node) => ({ ...node, y: node.y + topPadding })),
    edges: graph.edges.map((edge) => ({
      ...edge,
      points: edge.points?.map((point) => ({ ...point, y: point.y + topPadding })),
      labelPoint: edge.labelPoint
        ? { ...edge.labelPoint, y: edge.labelPoint.y + topPadding }
        : edge.labelPoint
    })),
    wireRoutes: shiftWireRoutes(graph.wireRoutes, { y: topPadding })
  };
}

export function applyWorkspaceOverrides(autoGraph, options = {}) {
  const legacyJoinPlacement = Object.hasOwn(options, "legacyJoinPlacement")
    ? options.legacyJoinPlacement === true : autoGraph?.legacyJoinPlacement === true;
  return placeNetlistBusJoins(autoGraph, { ...options, legacyJoinPlacement });
}

function isPromise(value) {
  return Boolean(value && typeof value.then === "function");
}
