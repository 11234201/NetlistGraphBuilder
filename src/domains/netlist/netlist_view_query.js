import { netlistPathIndex, addPathSideInputs } from "./show_path.js";
import { applyWorkspaceGraphTransforms, selectWorkspaceGraphView } from "./netlist_graph_projection.js";
import { resolveFoldedAliasRoots } from "./graph_object_refs.js";
import { projectPartialOutputs } from "./partial_output_projection.js";

// Domain query contract shared by DomainFeature and the cached product pipeline.
// Full-graph construction/caching and provider selection remain outside it.
export function queryNetlistView(fullGraph, query, transforms = {}) {
  if (query.mode === "hierarchy-overview" && !query.showPath?.enabled) {
    return { fullGraph, path: null, visibleGraph: selectWorkspaceGraphView(fullGraph, {
      viewMode: query.mode, moduleLibrary: query.moduleLibrary, signal: query.signal,
      hierarchyOverviewLimits: query.hierarchyOverviewLimits
    }) };
  }
  const path = query.showPath?.enabled ? netlistPathIndex(fullGraph).query(query.showPath) : null;
  const pathGraph = path ? { ...fullGraph, nodes: fullGraph.nodes.filter((n) => path.nodeIds.has(n.id)),
    edges: fullGraph.edges.filter((e) => path.edgeIds.has(e.id)) } : fullGraph;
  const selectedGraph = selectWorkspaceGraphView(pathGraph, {
    viewMode: path && ["search-first", "hierarchy-overview"].includes(query.mode) ? "whole" : query.mode,
    rootNodeIds: query.rootNodeIds,
    rootNetIds: query.rootNetIds,
    rootNodeId: query.rootNodeId,
    activeRootNodeId: query.activeRootNodeId,
    ...resolveFoldedAliasRoots(fullGraph, query.rootNodeIds ?? query.rootNodeId, query.activeRootNodeId, query.rootNetIds),
    maxDepth: query.maxDepth,
    faninDepth: query.faninDepth,
    fanoutDepth: query.fanoutDepth,
    maximumVisibleNodes: query.maximumVisibleNodes,
    maximumFrontier: query.maximumFrontier,
    preserveLegacyProjection: query.preserveLegacyProjection === true
  });
  const visible = path ? addPathSideInputs(fullGraph, selectedGraph, path)
    : query.mode === "whole" && !query.preserveLegacyProjection ? projectPartialOutputs(selectedGraph, transforms)
    : selectedGraph;
  return {
    fullGraph, path,
    // Search-first is an indexed empty view, not a graph to simplify or route.
    visibleGraph: !path && query.mode === "search-first" ? selectedGraph
      : applyWorkspaceGraphTransforms(visible, { ...transforms, fullGraph,
        preserveLegacyProjection: query.preserveLegacyProjection === true })
  };
}
