import { buildWorkspaceGraph, netlistRecognitionOptions } from "../domains/netlist/netlist_graph_projection.js";
import { queryNetlistView } from "../domains/netlist/netlist_view_query.js";
import { runViewPipeline } from "../application/view_pipeline.js";
import { measureDiagramGraph } from "../diagram/measure_graph.js";
import { measureNetlistGraph } from "../domains/netlist/measure_graph.js";
import { MEASURED_GRAPH_CONTRACT } from "../contracts/measured_graph.js";
import { applyWorkspaceOverrides, layoutWorkspaceGraphAutomatically } from "./layoutWorkspace.js";
import { createNetlistScene } from "../domains/netlist/netlist_scene.js";
import { compatibleGoldenSizes } from "../domains/netlist/golden_geometry.js";
import { normalizeNetlistPresentationPolicy } from "../domains/netlist/netlist_presentation_policy.js";
import { getNetlistSymbolGeometryKey } from "../domains/netlist/netlist_symbol_strategy.js";
import {
  NETLIST_BUS_PROJECTION_VERSION, projectNetlistBuses, projectForeignTerminalJoins, projectNetlistPath
} from "../domains/netlist/netlist_bus_projection.js";
import { createWorkspaceArtifactKey, workspaceArtifactReference } from "./workspaceArtifactCache.js";
import { DEFAULT_FOCUSED_VIEW_POLICY } from "../foundation/view_policy.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../layout/providerDefaults.js";
import { CELL_NAMING_VERSION } from "../infer/defaultCellRules.js";
import { EXPRESSION_SEMANTICS_VERSION } from "../infer/expression_semantics.js";
import { EXPRESSION_GRAPH_VERSION } from "../netlist/expression_graph.js";
import { OPERATOR_PROFILE_VERSION } from "../infer/operator_profiles.js";
import { ALWAYS_SEMANTICS_VERSION } from "../netlist/always_graph.js";
import { buildCrossHierarchyPathQuery } from "./cross_hierarchy_path_workspace.js";
import { buildLiveWorkspace, currentProviderWorkspaceRevision, queryProviderWorkspace, prepareProviderTraceRequest } from "./provider_workspace_query.js";
import { getProviderModuleSource } from "../domains/netlist/provider_source_registry.js";
import { resolveModuleNavigationQuery } from "./module_navigation_query.js";
import { pinHierarchyQuery } from "./pin_hierarchy_workspace.js";

// A cached positioned graph can outlive its canvas. Retain only a weak reference to the scene.
const positionedScenes = new WeakMap();

// Scope geometry reuse to immutable full graphs built here. An arbitrary
// prepared graph supplied by callers still keys by its own identity.
const timingGeometry = new WeakMap();

export function registerAlignedTimingGeometry(graph, aligned, ports) {
  const source = timingGeometry.get(graph);
  if (source) timingGeometry.set(aligned, { source, ports });
}

function refreshCachedTiming(cached, fullGraph) {
  if (!cached.fullGraphRef || cached.fullGraphRef === workspaceArtifactReference(fullGraph)) return cached;
  const byId = new Map(fullGraph.nodes.filter(node => node.timing).map(node => [node.id, node.timing]));
  const project = graph => {
    if (!graph) return graph;
    return { ...graph, ...(graph.timingSummary && { timingSummary: fullGraph.timingSummary }),
      nodes: graph.nodes.map(node => {
        if (!node.timing) return node;
        let timing = byId.get(node.id);
        // A projected bus displays the same worst bit as before. Its
        // measured ID names the bus, while the annotation names that bit.
        if (!timing && node.logicalNodeIds) {
          const bit = node.logicalNodeIds.find(id => byId.get(id)?.instance === node.timing.instance);
          timing = byId.get(bit);
        }
        return timing ? { ...node, timing } : node;
      }) };
  };
  return { sourceGraph: project(cached.sourceGraph), autoGraph: project(cached.autoGraph) };
}

function workspaceScene(graph, presentationPolicy, reusable, onSceneFailure, sceneFactory) {
  try {
    if (sceneFactory) return sceneFactory(graph, { presentationPolicy });
    if (!reusable || typeof WeakRef !== "function") return createNetlistScene(graph, { presentationPolicy });
    const policyKey = createWorkspaceArtifactKey(normalizeNetlistPresentationPolicy(presentationPolicy));
    const previous = positionedScenes.get(graph);
    const scene = previous?.policyKey === policyKey ? previous.ref.deref() : null;
    if (scene) return scene;
    const next = createNetlistScene(graph, { presentationPolicy });
    positionedScenes.set(graph, { policyKey, ref: new WeakRef(next) });
    return next;
  } catch (error) {
    onSceneFailure?.(error);
    throw error;
  }
}

export function refreshWorkspaceScene(workspace, previousPolicy, presentationPolicy, onSceneFailure) {
  const { graph } = workspace;
  if (!canRefreshWorkspaceScene(graph, previousPolicy, presentationPolicy)) return null;
  return { ...workspace, scene: workspaceScene(graph, presentationPolicy, true, onSceneFailure) };
}

export function canRefreshWorkspaceScene(graph, previousPolicy, presentationPolicy) {
  return Boolean(graph && previousPolicy?.connectionMode === presentationPolicy?.connectionMode &&
    getNetlistSymbolGeometryKey(graph, previousPolicy) === getNetlistSymbolGeometryKey(graph, presentationPolicy));
}

export function buildModuleWorkspace(options) {
  // Hosts without module Workers still use the same bounded live query. The
  // callback receives providerSource and cannot re-enter this branch.
  const live = !options.providerSource && getProviderModuleSource(options.module);
  if (live?.lazy) return buildLiveWorkspace(options, live, buildModuleWorkspace, new AbortController());
  const {
    module,
    moduleLibrary = [],
    graphOverrides = null,
    timing = null,
    timingDisplayPolicy = null,
    timingBadgeChoices = {},
    timingBadgePositions = {},
    showAliases = false,
    preserveLegacyProjection = false,
    viewMode = "whole",
    coneRootNodeId = null,
    focusedRootNodeIds = null,
    focusedRootNetIds = null,
    activeFocusedRootNodeId = null,
    coneDepth = 3,
    faninDepth = 3,
    fanoutDepth = 3,
    maximumVisibleNodes = DEFAULT_FOCUSED_VIEW_POLICY.maximumVisibleNodes,
    maximumFrontier = DEFAULT_FOCUSED_VIEW_POLICY.maximumFrontier,
    useFanoutHubs = true,
    layoutProvider,
    layoutPolicy,
    presentationPolicy = null,
    nodePositions = new Map(),
    nodeSizes = new Map(),
    preparedFullGraph = null,
    occurrenceRootModuleName = null,
    occurrencePath = null,
    artifactCache = null,
    artifactIdentity = null
  } = options;
  const currentProviderRevision = options.providerSource?.availableRevision ?? currentProviderWorkspaceRevision(module);
  if (getProviderModuleSource(module) && options.signal?.aborted)
    throw Object.assign(new Error("Provider workspace request was cancelled"), { name: "AbortError" });
  const legacyJoinPlacement = options.legacyJoinPlacement === true;
  const useBusProjection = presentationPolicy?.connectionMode === "bus" && !preserveLegacyProjection;
  const fullGraph = preparedFullGraph || buildModuleFullGraph({
    module,
    providerSource: options.providerSource,
    moduleLibrary,
    graphOverrides,
    ...netlistRecognitionOptions(options),
    connectionMode: presentationPolicy?.connectionMode,
    layoutProvider,
    timing,
    timingDisplayPolicy,
    timingBadgeChoices,
    timingBadgePositions,
    showAliases,
    occurrenceRootModuleName,
    occurrencePath,
    reuseWhileReferenced: layoutProvider?.id === DEFAULT_LAYOUT_PROVIDER_ID,
    artifactCache,
    artifactIdentity
  });
  if (options.navigationFocus || options.pinNavigation) {
    const navigationQuery = options.pinNavigation
      ? pinHierarchyQuery(fullGraph, module, options.pinNavigation.target, options.pinNavigation.threshold)
      : resolveModuleNavigationQuery(fullGraph, options);
    if (navigationQuery) {
      const workspace = buildModuleWorkspace({ ...options, ...navigationQuery, preparedFullGraph: fullGraph,
        navigationFocus: null, pinNavigation: null });
      const finish = value => ({ ...value, navigationQuery });
      return isPromise(workspace) ? workspace.then(finish) : finish(workspace);
    }
  }
  if (viewMode === "search-first" && !options.showPath?.enabled) {
    const { visibleGraph: emptyGraph } = queryNetlistView(fullGraph, { mode: "search-first" });
    return {
      fullGraph,
      sourceGraph: emptyGraph,
      autoGraph: emptyGraph,
      graph: emptyGraph,
      scene: workspaceScene(emptyGraph, presentationPolicy, false, options.onSceneFailure, options.sceneFactory)
    };
  }
  const autoIdentity = artifactIdentity && {
    ...artifactIdentity,
    stage: "positioned-auto",
    showPath: options.showPath?.enabled ? options.showPath : null,
    fullGraph: timingGeometry.get(fullGraph) ?? workspaceArtifactReference(fullGraph),
    providerInstance: workspaceArtifactReference(layoutProvider),
    sourceCapability: options.providerSource?.leaseId ?? workspaceArtifactReference(getProviderModuleSource(module)),
    currentProviderRevision,
    moduleName: module?.name || null,
    preserveLegacyProjection,
    connectionProjection: preserveLegacyProjection ? null : NETLIST_BUS_PROJECTION_VERSION,
    symbolGeometry: getNetlistSymbolGeometryKey(fullGraph, presentationPolicy),
    viewMode,
    coneRootNodeId,
    focusedRootNodeIds,
    focusedRootNetIds,
    activeFocusedRootNodeId,
    coneDepth,
    faninDepth,
    fanoutDepth,
    maximumVisibleNodes,
    maximumFrontier,
    useFanoutHubs,
    unroutedNets: graphOverrides?.unroutedNets,
    layoutProvider: layoutProvider?.id || null,
    legacyJoinPlacement,
    layoutPolicy
  };
  const cachedGeometry = artifactCache && autoIdentity
    ? artifactCache.get(createWorkspaceArtifactKey(autoIdentity))
    : null;
  const reuseScene = artifactCache && autoIdentity && layoutProvider?.id === DEFAULT_LAYOUT_PROVIDER_ID;
  if (cachedGeometry) {
    const cachedPipeline = refreshCachedTiming(cachedGeometry, fullGraph);
    const graph = applyWorkspaceOverrides(cachedPipeline.autoGraph, {
      legacyJoinPlacement,
      layoutPolicy,
      nodePositions,
      nodeSizes: compatibleGoldenSizes(cachedPipeline.autoGraph, nodeSizes, options.savedProjectionVersion),
      // A cached auto graph already has provider diagnostics. Local routing
      // checks the changed candidates; a full graph validation would scan all
      // unchanged edges again and dominates large mapped cases.
      validate: cachedPipeline.autoGraph.layoutStatus === "routed" ? false : true,
      // Reroute only edges whose endpoint/path is actually invalidated;
      // updateWireRoutes still rebuilds the affected net group from all edges.
      // The cached graph keeps its prior provider status/diagnostics; a later
      // explicit full rebuild remains the authoritative validation boundary.
      expandNetGroups: false
    });
    return {
      fullGraph,
      sourceGraph: cachedPipeline.sourceGraph,
      autoGraph: cachedPipeline.autoGraph,
      graph,
      scene: workspaceScene(graph, presentationPolicy, reuseScene, options.onSceneFailure, options.sceneFactory)
    };
  }
  if (options.providerSource && !options.providerTrace) {
    const providerRequest = prepareProviderTraceRequest({ module, fullGraph, options });
    if (providerRequest) return { providerRequest };
  }
  const pipeline = runViewPipeline({
    query: () => queryProviderWorkspace({ module, fullGraph, options }) ||
      (options.showPath?.enabled && options.showPath.acrossHierarchy ? buildCrossHierarchyPathQuery(fullGraph, options)
      : queryNetlistView(fullGraph, {
      mode: viewMode,
      showPath: options.showPath,
      rootNodeIds: focusedRootNodeIds ?? coneRootNodeId,
      rootNetIds: focusedRootNetIds,
      rootNodeId: coneRootNodeId,
      activeRootNodeId: activeFocusedRootNodeId,
      maxDepth: coneDepth,
      faninDepth,
      fanoutDepth,
      maximumVisibleNodes,
      maximumFrontier,
      preserveLegacyProjection, moduleLibrary, signal: options.signal
    }, {
      unroutedNets: graphOverrides?.unroutedNets,
      useFanoutHubs,
    })),
    project: (result) => preserveLegacyProjection || result.visibleGraph.view?.mode === "hierarchy-overview" ||
      result.visibleGraph.view?.mode === "cross-hierarchy-path" && !result.visibleGraph.view?.providerTrace
      ? result.visibleGraph : projectForeignTerminalJoins(
      useBusProjection ? projectNetlistBuses(result.visibleGraph, result.fullGraph) : result.visibleGraph, result.fullGraph),
    measure: (graph) => layoutProvider?.measurementContract === MEASURED_GRAPH_CONTRACT
      ? measureNetlistGraph(graph, { cellPinPitch: layoutPolicy?.spacing?.cellPinPitch,
        cellSpacing: layoutPolicy?.spacing?.cellSpacing,
        focusedOrderGroups: layoutProvider.id === "native-layered", presentationPolicy })
      : measureDiagramGraph(graph, { cellPinPitch: layoutPolicy?.spacing?.cellPinPitch }),
    layout: (graph) => layoutWorkspaceGraphAutomatically(graph, {
      layoutProvider, layoutPolicy, legacyJoinPlacement, signal: options.signal, jobId: options.jobId,
      onProgress: options.onProgress, nativeLayered: options.nativeLayered
    }),
    applyOverrides: (autoGraph) => {
      if (options.signal?.aborted) throw Object.assign(new Error("Workspace request was cancelled"), { name: "AbortError" });
      return applyWorkspaceOverrides(autoGraph, { layoutPolicy, nodePositions, legacyJoinPlacement,
        nodeSizes: compatibleGoldenSizes(autoGraph, nodeSizes, options.savedProjectionVersion) });
    },
    createScene: (graph, request) => workspaceScene(graph, request.presentationPolicy, reuseScene, request.onSceneFailure, request.sceneFactory)
  }, options);
  const finalize = (result) => {
    const cached = {
      ...(timingGeometry.has(fullGraph) && { fullGraphRef: workspaceArtifactReference(fullGraph) }),
      sourceGraph: result.diagram,
      autoGraph: withPath(result.autoGraph, result.queryResult.path)
    };
    if (artifactCache && autoIdentity) artifactCache.put(
      createWorkspaceArtifactKey(autoIdentity),
      cached,
      { documentId: artifactIdentity.documentId, sessionId: artifactIdentity.sessionId }
    );
    return {
      fullGraph: result.queryResult.fullGraph,
      sourceGraph: result.diagram,
      autoGraph: cached.autoGraph,
      graph: withPath(result.graph, result.queryResult.path),
      scene: result.scene
    };
  };
  return isPromise(pipeline) ? pipeline.then(finalize) : finalize(pipeline);
}

export function buildModuleFullGraph(options = {}) {
  const {
    module,
    moduleLibrary = [],
    graphOverrides = null,
    timing = null,
    timingDisplayPolicy = null,
    timingBadgeChoices = {},
    timingBadgePositions = {},
    showAliases = false,
    occurrenceRootModuleName = null,
    occurrencePath = null,
    reuseWhileReferenced = false,
    artifactCache = null,
    artifactIdentity = null
  } = options;
  const recognition = netlistRecognitionOptions(options);
  const { cellConfig = null, cellLibrary, operatorProfiles } = recognition;
  const currentProviderRevision = options.providerSource?.availableRevision ?? currentProviderWorkspaceRevision(module);
  const identity = artifactIdentity && {
    ...artifactIdentity,
    stage: "full-graph",
    moduleName: module?.name || null,
    graphOverrides,
    // Key only the effective profile, including when a request overrides the
    // profile in Cell Config. Keep the immutable library out of serialization.
    cellConfig: operatorProfiles ? { ...cellConfig, operatorProfiles } : cellConfig,
    cellLibrary: workspaceArtifactReference(cellLibrary),
    builtinCellRecognition: recognition.builtinCellRecognition,
    maximumMaterializedBits: recognition.maximumMaterializedBits,
    cellNamingVersion: CELL_NAMING_VERSION,
    expressionSemanticsVersion: EXPRESSION_SEMANTICS_VERSION,
    expressionGraphVersion: EXPRESSION_GRAPH_VERSION,
    alwaysSemanticsVersion: ALWAYS_SEMANTICS_VERSION,
    operatorProfileVersion: OPERATOR_PROFILE_VERSION,
    legacyAliasProjection: options.preserveLegacyProjection === true && !showAliases && module?.assigns?.length > 0,
    connectionMode: !options.preserveLegacyProjection && options.connectionMode === "bits" ? "bits" : null,
    timing,
    currentProviderRevision,
    timingAncestors: options.providerSource?.timingAncestors,
    timingDisplayPolicy,
    timingBadgeChoices,
    timingBadgePositions,
    showAliases,
    occurrenceRootModuleName,
    occurrencePath
  };
  const key = identity ? createWorkspaceArtifactKey(identity) : null;
  const cached = artifactCache && key ? artifactCache.get(key, { reuseWhileReferenced }) : null;
  if (cached) return cached;
  const graph = buildWorkspaceGraph(module, {
    moduleLibrary,
    graphOverrides,
    ...recognition,
    connectionMode: options.preserveLegacyProjection ? undefined : options.connectionMode,
    timing,
    currentProviderRevision,
    timingAncestors: options.providerSource?.timingAncestors,
    timingDisplayPolicy,
    timingBadgeChoices,
    timingBadgePositions,
    showAliases,
    occurrenceRootModuleName,
    occurrencePath
  });
  if (artifactCache && identity && timing && !options.providerSource && !getProviderModuleSource(module)) {
    // Keep every structural, scope and report dependency. Only the three
    // display inputs are independent of measurement, placement and routing.
    const { timingDisplayPolicy, timingBadgeChoices, timingBadgePositions, ...source } = identity;
    timingGeometry.set(graph, createWorkspaceArtifactKey({
      ...source, stage: "timed-geometry", timing: workspaceArtifactReference(timing)
    }));
  }
  if (artifactCache && key) artifactCache.put(key, graph, {
    reuseWhileReferenced, documentId: artifactIdentity.documentId,
    sessionId: artifactIdentity.sessionId
  });
  return graph;
}

function withPath(graph, path) {
  if (path?.operation === "show-path.cross-hierarchy") return { ...graph, path, pathEdgeIds: path.edgeIds };
  const projected = projectNetlistPath(graph, path);
  return projected ? { ...graph, path: projected, pathEdgeIds: projected.edgeIds } : graph;
}

function isPromise(value) {
  return Boolean(value && typeof value.then === "function");
}
