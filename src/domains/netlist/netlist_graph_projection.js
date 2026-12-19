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
import { projectConstantDrivers } from "./constant_driver_projection.js";
import { findGraphNetEdges, resolveGraphSignalRange } from "./graph_object_refs.js";
import { preserveAliasDriverAmbiguity } from "./reconvergence_scope.js";
import { createHierarchyOverview, hierarchyOverviewSubmoduleCount } from "./hierarchy_overview.js";
import { mergeProviderGraphOverrides } from "./provider_ir_adapter.js";
import { deriveTimingDataset } from "../../timing/timing_freshness.js";

// Keep request-level profiles and the bit budget together across full graphs,
// hierarchy templates and Compare. The inference layer owns profile precedence.
export function netlistRecognitionOptions(options) {
  const preserveLegacyProjection = options.preserveLegacyProjection === true;
  return {
    cellConfig: options.cellConfig,
    cellLibrary: options.cellLibrary,
    operatorProfiles: options.operatorProfiles ?? undefined,
    maximumMaterializedBits: options.maximumMaterializedBits,
    builtinCellRecognition: options.builtinCellRecognition !== false && !preserveLegacyProjection,
    preserveLegacyProjection
  };
}

export function buildWorkspaceGraph(module, options = {}) {
  const graph = buildSchematicGraph(module, {
    overrides: mergeProviderGraphOverrides(module, options.graphOverrides),
    moduleLibrary: options.moduleLibrary || [],
    ...netlistRecognitionOptions(options),
    connectionMode: options.preserveLegacyProjection ? undefined : options.connectionMode,
    occurrenceRootModuleName: options.occurrenceRootModuleName || null,
    occurrencePath: options.occurrencePath || null
  });
  const timing = options.timing?.providerBinding && options.timing.allowCriticalHighlight !== false
    ? deriveTimingDataset(options.timing, { ...module.providerBinding,
      ...(options.currentProviderRevision && { sourceRevision: options.currentProviderRevision }) },
    { moduleName: module.name, rootModuleName: options.occurrenceRootModuleName || module.name,
      occurrencePath: options.occurrencePath || [] }) : options.timing;
  const signalQuery = timing ? getSignalConnectionQuery(graph) : null;
  const annotatedGraph = annotateGraphTiming(graph, timing, {
    querySignalDrivers: signalQuery?.queryDrivers,
    resolveSignalRange: signalQuery?.resolveRange,
    displayPolicy: options.timingDisplayPolicy,
    badgeChoices: options.timingBadgeChoices || {},
    badgePositions: options.timingBadgePositions || {},
    moduleLibrary: options.moduleLibrary || [],
    timingAncestors: options.timingAncestors,
    occurrenceRootModuleName: options.occurrenceRootModuleName || null,
    occurrencePath: options.occurrencePath || null
  });
  const normalized = normalizeGraphAliases(annotatedGraph, { showAliases: options.showAliases === true,
    preserveLegacyProjection: options.preserveLegacyProjection });
  const scoped = applyOccurrenceContext(preserveAliasDriverAmbiguity(normalized, annotatedGraph), options.occurrencePath);
  return module.providerBinding && module.hydrated === false
    ? { ...scoped, providerDirectory: true, providerChildCount: module.providerChildCount } : scoped;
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
    return { ...fullGraph, nodes: [], edges: [], view: { mode: "search-first", totalNodes: fullGraph.nodes.length,
      ...(fullGraph.providerDirectory && { providerDirectory: true }),
      submoduleCount: hierarchyOverviewSubmoduleCount(fullGraph) } };
  }
  if (viewMode === "hierarchy-overview") return createHierarchyOverview(fullGraph, {
    moduleLibrary: options.moduleLibrary, signal: options.signal, limits: options.hierarchyOverviewLimits
  });
  if (viewMode === "whole") return fullGraph;
  if (viewMode === "focused") {
    const requestedRootIds = options.rootNodeIds === undefined ? options.rootNodeId : options.rootNodeIds;
    const roots = Array.isArray(requestedRootIds) ? requestedRootIds : requestedRootIds ? [requestedRootIds] : [];
    const encodedNetRoots = roots.filter((id) => typeof id === "string" && id.startsWith("net:"));
    const rootNodeIds = roots.filter((id) => !(typeof id === "string" && id.startsWith("net:")));
    const requestedNetRoots = options.rootNetIds || encodedNetRoots.map((id) => id.slice(4));
    const netRoots = Array.isArray(requestedNetRoots) ? requestedNetRoots : [requestedNetRoots];
    const rootNetIds = !options.preserveLegacyProjection && netRoots.length
      ? resolveFocusedRootNets(fullGraph, netRoots)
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

function resolveFocusedRootNets(graph, roots) {
  const aliases = createGraphAliasIndex(graph);
  const expanded = expandGraphAliases(roots, aliases);
  if (!graph.signalConnections) return [...expanded];

  const existing = new Set(graph.edges.map(edge => edge.net));
  const ranges = roots.filter(root => !existing.has(root) && !aliases.has(root))
    .map(root => resolveGraphSignalRange(graph, root)).filter(Boolean);
  if (!ranges.length) return [...expanded];

  const query = getSignalConnectionQuery(graph);
  const drivers = new Set(), loads = new Set();
  for (const range of ranges) {
    for (const edge of findGraphNetEdges(graph, range)) expanded.add(edge.net);
    addFocusedTerminals(drivers, query.queryDrivers(range));
    addFocusedTerminals(loads, query.queryLoads(range));
  }
  // Alias normalization can leave only the downstream spelling on an edge.
  // A range root reaches that edge through its proven physical terminal.
  for (const edge of graph.edges) {
    if (drivers.has(terminalKey(edge.source, edge.sourcePin)) || loads.has(terminalKey(edge.target, edge.targetPin))) {
      expanded.add(edge.net);
    }
  }
  return [...expandGraphAliases(expanded, aliases)];
}

function addFocusedTerminals(terminals, result) {
  for (const match of result.matches) {
    if (match.proof?.kind !== "exact-slot") continue;
    for (const { nodeId, pin } of match.projections) terminals.add(terminalKey(nodeId, pin));
  }
}

function terminalKey(nodeId, pin) {
  return JSON.stringify([nodeId, pin]);
}

export const SEARCH_FIRST_NODE_THRESHOLD = 500;

export function shouldUseSearchFirst(value, threshold = SEARCH_FIRST_NODE_THRESHOLD) {
  if (value?.providerBinding && value.hydrated === false) return true;
  const count = Array.isArray(value?.nodes) ? value.nodes.length : Array.isArray(value?.cells) ? value.cells.length : 0;
  const limit = Number.isFinite(Number(threshold)) ? Math.max(1, Math.floor(Number(threshold))) : SEARCH_FIRST_NODE_THRESHOLD;
  return count > limit;
}

export function resolveCellConfigRefreshView({ module, fullGraph, selectedNodeId, viewMode, focusedRootNodeIds, coneRootNodeId }, threshold = SEARCH_FIRST_NODE_THRESHOLD) {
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
  if (!options.preserveLegacyProjection) result = projectConstantDrivers(result);
  if (options.useFanoutHubs !== false) result = simplifyFanoutWithHubs(result);
  return result;
}
