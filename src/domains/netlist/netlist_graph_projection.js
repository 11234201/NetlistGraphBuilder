import { normalizeGraphAliases, createGraphAliasIndex, expandGraphAliases } from "../../analysis/aliasNormalizer.js";
import { simplifyFanoutWithHubs } from "../../analysis/fanoutHub.js";
import { createFocusedNeighborhoodGraph } from "../../analysis/graphCone.js";
import { projectFocusedBoundaries } from "../../analysis/focusBoundary.js";
import { normalizeFocusedRootIds, normalizeViewMode } from "../../foundation/view_policy.js";
import { buildSchematicGraph } from "../../netlist/graph.js";
import { getSignalConnectionQuery } from "../../netlist/signal_connection_query.js";
import { annotateGraphTiming } from "../../timing/timingAnnotation.js";
import { omitUnroutedNets } from "./net_routing.js";
import { projectAliasRoutingIdentity } from "./alias_routing_identity.js";
import { preserveAliasDriverAmbiguity } from "./reconvergence_scope.js";

export function buildWorkspaceGraph(module, options = {}) {
  const graph = buildSchematicGraph(module, {
    overrides: options.graphOverrides,
    moduleLibrary: options.moduleLibrary || [],
    cellLibrary: options.cellLibrary,
    cellConfig: options.cellConfig,
    connectionMode: options.preserveLegacyProjection ? undefined : options.connectionMode,
    occurrenceRootModuleName: options.occurrenceRootModuleName || null,
    occurrencePath: options.occurrencePath || null,
    builtinCellRecognition: options.builtinCellRecognition !== false && options.preserveLegacyProjection !== true
  });
  const signalQuery = options.timing ? getSignalConnectionQuery(graph) : null;
  const annotatedGraph = annotateGraphTiming(graph, options.timing, {
    querySignalDrivers: signalQuery?.queryDrivers,
    displayPolicy: options.timingDisplayPolicy,
    badgeChoices: options.timingBadgeChoices || {},
    badgePositions: options.timingBadgePositions || {},
    moduleLibrary: options.moduleLibrary || [],
    occurrenceRootModuleName: options.occurrenceRootModuleName || null,
    occurrencePath: options.occurrencePath || null
  });
  const normalized = normalizeGraphAliases(annotatedGraph, { showAliases: options.showAliases === true });
  return applyOccurrenceContext(preserveAliasDriverAmbiguity(normalized, annotatedGraph), options.occurrencePath);
}

function applyOccurrenceContext(graph, occurrencePath) {
  if (!Array.isArray(occurrencePath) || occurrencePath.length === 0) return graph;
  return {
    ...graph,
    nodes: graph.nodes.map((node) => ({
      ...node,
      ref: node.ref ? { ...node.ref, occurrencePath: [...occurrencePath] } : node.ref
    }))
  };
}

export function selectWorkspaceGraphView(fullGraph, options = {}) {
  const viewMode = normalizeViewMode(options.viewMode);
  if (viewMode === "search-first") {
    return { ...fullGraph, nodes: [], edges: [], view: { mode: "search-first", totalNodes: fullGraph.nodes.length } };
  }
  if (viewMode === "whole") return fullGraph;
  if (viewMode === "focused") {
    const requestedRootIds = options.rootNodeIds === undefined ? options.rootNodeId : options.rootNodeIds;
    const roots = Array.isArray(requestedRootIds) ? requestedRootIds : requestedRootIds ? [requestedRootIds] : [];
    const encodedNetRoots = roots.filter((id) => typeof id === "string" && id.startsWith("net:"));
    const rootNodeIds = roots.filter((id) => !(typeof id === "string" && id.startsWith("net:")));
    const requestedNetRoots = options.rootNetIds || encodedNetRoots.map((id) => id.slice(4));
    const netRoots = Array.isArray(requestedNetRoots) ? requestedNetRoots : [requestedNetRoots];
    const rootNetIds = !options.preserveLegacyProjection && netRoots.length
      ? [...expandGraphAliases(netRoots, createGraphAliasIndex(fullGraph))]
      : requestedNetRoots;
    return projectFocusedBoundaries(createFocusedNeighborhoodGraph(fullGraph, rootNodeIds, {
      rootNodeIds,
      rootNetIds,
      activeRootNodeId: options.activeRootNodeId,
      faninDepth: options.faninDepth,
      fanoutDepth: options.fanoutDepth,
      maximumVisibleNodes: options.maximumVisibleNodes,
      maximumFrontier: options.maximumFrontier
    }), {
      fullGraph: options.preserveLegacyProjection ? null : fullGraph,
      retainFanoutContinuations: !options.preserveLegacyProjection
    });
  }
  return fullGraph;
}

export function shouldUseSearchFirst(value, threshold = 500) {
  const count = Array.isArray(value?.nodes) ? value.nodes.length : Array.isArray(value?.cells) ? value.cells.length : 0;
  const limit = Number.isFinite(Number(threshold)) ? Math.max(1, Math.floor(Number(threshold))) : 500;
  return count > limit;
}

export function resolveCellConfigRefreshView({ module, fullGraph, selectedNodeId, viewMode, focusedRootNodeIds, coneRootNodeId }, threshold = 500) {
  if (!shouldUseSearchFirst(module, threshold)) return { viewMode: normalizeViewMode(viewMode), coneRootNodeId: null };
  const selected = fullGraph?.nodes?.find((node) => node.id === selectedNodeId);
  if (selected?.kind === "cell") {
    const rootNodeIds = normalizeFocusedRootIds(focusedRootNodeIds, coneRootNodeId);
    const result = { viewMode: "focused", coneRootNodeId: rootNodeIds[0] || selectedNodeId };
    if (rootNodeIds.length > 1) result.rootNodeIds = rootNodeIds;
    return result;
  }
  return { viewMode: "search-first", coneRootNodeId: null };
}

export function applyWorkspaceGraphTransforms(graph, options = {}) {
  let result = omitUnroutedNets(graph, options.unroutedNets, options.fullGraph || graph);
  if (!options.preserveLegacyProjection) result = projectAliasRoutingIdentity(result, options.fullGraph || graph);
  if (options.useFanoutHubs !== false) result = simplifyFanoutWithHubs(result);
  return result;
}
