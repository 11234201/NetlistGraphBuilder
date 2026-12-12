import { alignModulePorts, compareModules } from "../analysis/moduleCompare.js";
import { normalizeFocusedRootNodeIds } from "./focusedViewPolicy.js";
import { buildModuleFullGraph, buildModuleWorkspace, canRefreshWorkspaceScene, refreshWorkspaceScene,
  registerAlignedTimingGeometry } from "./moduleWorkspace.js";
import { shouldUseSearchFirst } from "./graphWorkspace.js";
import { workspaceArtifactReference } from "./workspaceArtifactCache.js";
import { scopedPresentationPolicy } from "./netlist_presentation_scope.js";
import { pinHierarchyQuery } from "./pin_hierarchy_workspace.js";
import { findCompareNode } from "../domains/netlist/compare_objects.js";

export function prepareCompareOverview(compare, bridge, { overviewCandidate, focusCandidate, pathCandidate }) {
  const overviewSides = overviewCandidate?.sides || [];
  const changedSides = overviewCandidate ? overviewSides : focusCandidate?.retainPeer ? focusCandidate.sides : null;
  const viewModes = { ...compare.viewModes };
  const showPath = { ...compare.showPath, ...pathCandidate };
  for (const side of focusCandidate?.sides || []) viewModes[side] = null;
  for (const side of overviewSides) {
    viewModes[side] = "hierarchy-overview";
    showPath[side] = null;
  }
  const retained = new Map(changedSides ? ["left", "right"]
    .filter(side => !changedSides.includes(side) && compare.graphs[side])
    .map(side => [side, { graph: compare.graphs[side], fullGraph: compare.fullGraphs[side],
      autoGraph: compare.autoGraphs[side], scene: compare.scenes[side] }]) : []);
  return {
    viewModes, showPath, retained,
    prepare({ fullGraphs, workspaceInputs }) {
      for (const [side, workspace] of retained) {
        fullGraphs[side] = workspace.fullGraph;
        workspaceInputs[side] = bridge.readState(side);
      }
    }
  };
}

export function prepareComparePresentation({ candidate, currentPolicies, reusableWorkspace, canRefresh = () => true }) {
  const policies = candidate ? Object.fromEntries(Object.entries(currentPolicies).map(([side, current]) => [side,
    candidate.presentationPolicies?.[side] || scopedPresentationPolicy(candidate.presentationPolicy, current)])) : currentPolicies;
  const reusableSides = reusableWorkspace ? Object.keys(policies).filter(side => canRefresh(side) && canRefreshWorkspaceScene(
    reusableWorkspace.graphs[side], currentPolicies[side], policies[side])) : [];
  return {
    policies,
    fullGraphs: reusableSides.length === 2 ? reusableWorkspace.fullGraphs : null,
    refreshSide(side, previousArtifact, onSceneFailure) {
      if (!reusableSides.includes(side)) return null;
      return refreshWorkspaceScene({ ...previousArtifact, fullGraph: reusableWorkspace.fullGraphs[side],
        autoGraph: reusableWorkspace.autoGraphs[side], graph: reusableWorkspace.graphs[side]
      }, currentPolicies[side], policies[side], onSceneFailure);
    }
  };
}

export function assembleCompareWorkspace({ prepared, results, reusableGraphs, analysis, leftModule, rightModule, analyze = compareModules }) {
  const [left, right] = results.map(result => result.artifact.value);
  // Only collect results once the pair is ready. A retained peer already
  // supplies its committed graph and query through the navigation bridge.
  for (const side of Object.keys(prepared.workerQueries || {})) {
    if (prepared.fullGraphs[side]) continue;
    const workspace = side === "left" ? left : right;
    prepared.fullGraphs[side] = workspace.fullGraph;
    if (workspace.workspaceInput) prepared.workspaceInputs[side] = workspace.workspaceInput;
  }
  return {
    fullGraphs: prepared.fullGraphs,
    autoGraphs: { left: left.autoGraph, right: right.autoGraph },
    graphs: { left: left.graph, right: right.graph },
    scenes: { left: left.scene, right: right.scene },
    analysis: reusableGraphs ? analysis : analyze(leftModule, rightModule, prepared.fullGraphs.left, prepared.fullGraphs.right)
  };
}

// Only the common port order crosses the side boundary. Source, overrides,
// presentation and occurrence are all scoped to the side's own document.
function sideModuleOptions(options, side, module, workspaceInput) {
  const identity = options.sideArtifactIdentities?.[side] || options.artifactIdentity;
  return {
    module,
    document: options.sideDocuments?.[side] || options.document,
    moduleLibrary: options.sideModuleLibraries?.[side] || options.moduleLibrary,
    builtinCellRecognition: options.builtinCellRecognition,
    preserveLegacyProjection: options.preserveLegacyProjection,
    graphOverrides: options.graphOverrides?.[side],
    timing: sideValue(options.sideTiming, side, options.timing, options.independentTiming),
    timingDisplayPolicy: options.timingDisplayPolicy,
    timingBadgeChoices: options.timingBadgeChoices?.[side] || options.timingBadgeChoices,
    timingBadgePositions: options.timingBadgePositions?.[side] || options.timingBadgePositions,
    showAliases: options.showAliases,
    cellConfig: options.cellConfig,
    cellLibrary: options.cellLibrary,
    occurrenceRootModuleName: options.occurrenceContexts?.[side]?.rootModuleName,
    occurrencePath: options.occurrenceContexts?.[side]?.occurrencePath,
    layoutProvider: options.layoutProvider,
    layoutPolicy: options.layoutPolicy,
    presentationPolicy: options.presentationPolicies?.[side] || options.presentationPolicy,
    nodePositions: options.nodePositions?.[side],
    nodeSizes: options.nodeSizes?.[side],
    useFanoutHubs: options.useFanoutHubs,
    artifactCache: options.artifactCache,
    artifactIdentity: identity && { ...identity, sessionId: `compare:${side}`, unitId: module?.name },
    ...workspaceInput,
    legacyJoinPlacement: options.legacyJoinPlacements?.[side] === true,
    showPath: options.showPath?.[side],
    signal: options.sideSignal || options.signal,
    onProgress: options.onProgress,
    jobId: options.jobId,
    onSceneFailure: options.onSceneFailure
  };
}

function alignedSideGraph(options, ports) {
  const { artifactIdentity, artifactCache } = options;
  const graph = buildModuleFullGraph({ ...options, connectionMode: options.presentationPolicy?.connectionMode });
  const key = { stage: "compare-port-order", graph: workspaceArtifactReference(graph), ports };
  const cached = artifactCache?.get(key);
  if (cached) return cached;
  const aligned = { ...graph, nodes: graph.nodes.map(node => ({ ...node })) };
  registerAlignedTimingGeometry(graph, aligned, ports);
  ports.forEach((name, order) => {
    for (const kind of ["input", "output"]) {
      const node = findCompareNode(aligned, "port", name, kind);
      if (node) node.order = order;
    }
  });
  artifactCache?.put(key, aligned, { documentId: artifactIdentity?.documentId, sessionId: artifactIdentity?.sessionId });
  return aligned;
}

export function prepareCompareWorkspace(options = {}, compute) {
  throwIfAborted(options.signal);
  const ports = alignModulePorts(options.leftModule, options.rightModule).map(port => port.name);
  const prepared = { fullGraphs: {}, workspaceInputs: {} };
  for (const side of ["left", "right"]) {
    const module = options[side + "Module"];
    const query = sideQuery(options, side);
    if (compute?.supports({ module, layoutProvider: options.layoutProvider })) {
      prepared.workerQueries ??= {};
      prepared.workerQueries[side] = { ...query, ports };
      continue;
    }
    const graph = alignedSideGraph(sideModuleOptions(options, side, module), ports);
    prepared.fullGraphs[side] = graph;
    const input = resolveSideInput(module, graph, query);
    if (input) prepared.workspaceInputs[side] = input;
  }
  throwIfAborted(options.signal);
  return prepared;
}

// The Worker holds the source IR and the cache. Resolve port IDs and pin
// destinations against the same aligned graph that the layout will consume.
export async function buildWorkerCompareSide(options) {
  const { compareQuery, module, signal } = options;
  throwIfAborted(signal);
  const preparedFullGraph = alignedSideGraph(options, compareQuery.ports);
  const workspaceInput = resolveSideInput(module, preparedFullGraph, compareQuery);
  throwIfAborted(signal);
  const workspace = await buildModuleWorkspace({ ...options, preparedFullGraph, ...workspaceInput });
  throwIfAborted(signal);
  return { ...workspace, workspaceInput };
}

export function buildCompareSideWorkspace(options = {}) {
  const { side, module, fullGraph, workspaceInput, compareQuery, signal, onSideStatus = () => {} } = options;
  const input = sideModuleOptions(options, side, module, workspaceInput);
  const activeSignal = input.signal;
  throwIfAborted(signal);
  throwIfAborted(activeSignal);
  onSideStatus(side, "loading", { moduleName: module?.name || null });
  try {
    const result = compareQuery
      ? options.compute.build({ ...input, compareQuery })
      : buildModuleWorkspace({ ...input, preparedFullGraph: fullGraph });
    const finish = (value) => {
      throwIfAborted(signal);
      throwIfAborted(activeSignal);
      onSideStatus(side, "ready", { moduleName: module?.name || null });
      return value;
    };
    if (isPromise(result)) {
      return result.then(finish).catch((error) => {
        onSideStatus(side, error?.name === "AbortError" ? "cancelled" : "failed", {
          moduleName: module?.name || null,
          error
        });
        throw error;
      });
    }
    return finish(result);
  } catch (error) {
    onSideStatus(side, error?.name === "AbortError" ? "cancelled" : "failed", {
      moduleName: module?.name || null,
      error
    });
    throw error;
  }
}

export function buildCompareWorkspace(options = {}) {
  const {
    leftModule,
    rightModule,
    signal = null,
    onSideStatus = () => {}
  } = options;
  const prepared = prepareCompareWorkspace(options);
  const buildSide = (side, module) => buildCompareSideWorkspace({
    ...options,
    side,
    module,
    fullGraph: prepared.fullGraphs[side],
    workspaceInput: prepared.workspaceInputs[side],
    signal,
    onSideStatus
  });
  const leftLayout = buildSide("left", leftModule);
  const rightLayout = buildSide("right", rightModule);
  const finalize = ([left, right]) => {
    throwIfAborted(signal);
    return {
      fullGraphs: prepared.fullGraphs,
      autoGraphs: { left: left.autoGraph, right: right.autoGraph },
      graphs: { left: left.graph, right: right.graph },
      scenes: { left: left.scene, right: right.scene },
      analysis: (options.analyzeCompare || compareModules)(leftModule, rightModule, prepared.fullGraphs.left, prepared.fullGraphs.right)
    };
  };
  return isPromise(leftLayout) || isPromise(rightLayout)
    ? Promise.all([leftLayout, rightLayout]).then(finalize)
    : finalize([leftLayout, rightLayout]);
}

function sideQuery(options, side) {
  return {
    side,
    outputName: options.outputName,
    coneDepth: options.coneDepth,
    faninDepth: options.faninDepth,
    fanoutDepth: options.fanoutDepth,
    focusedRootNodeIds: options.focusedRootNodeIds?.[side],
    activeFocusedRootNodeId: options.activeFocusedRootNodeId?.[side],
    viewMode: options.viewModes?.[side],
    forceWhole: options.forceWhole,
    searchFirstThreshold: options.searchFirstThreshold,
    pathEnabled: Boolean(options.showPath?.[side]?.enabled)
  };
}

function resolveSideInput(module, graph, query) {
  const { pinTarget, viewMode, outputName, coneDepth = 3, faninDepth = coneDepth, fanoutDepth = coneDepth } = query;
  if (pinTarget) return pinHierarchyQuery(graph, module, pinTarget);
  if (viewMode === "hierarchy-overview") return { viewMode };
  const rootNodeIds = normalizeFocusedRootNodeIds(query.focusedRootNodeIds);
  if (rootNodeIds.length || viewMode === "focused") {
    return {
      viewMode: "focused",
      focusedRootNodeIds: rootNodeIds,
      activeFocusedRootNodeId: query.activeFocusedRootNodeId || rootNodeIds[0],
      faninDepth,
      fanoutDepth
    };
  }
  if (outputName) {
    return {
      viewMode: "fanin",
      coneRootNodeId: findCompareNode(graph, "port", outputName, "output")?.id,
      coneDepth,
      faninDepth: coneDepth,
      fanoutDepth: 0
    };
  }
  if (!query.forceWhole && shouldUseSearchFirst(module, query.searchFirstThreshold)) {
    return { viewMode: query.pathEnabled ? "whole" : "search-first" };
  }
}

export function resolveCompareWorkspaceInputs(options) {
  const workspaceInputs = {};
  for (const side of ["left", "right"]) {
    const input = resolveSideInput(options[side + "Module"], options.fullGraphs?.[side], sideQuery(options, side));
    if (input) workspaceInputs[side] = input;
  }
  return workspaceInputs;
}

function isPromise(value) {
  return Boolean(value && typeof value.then === "function");
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const error = new Error("Compare workspace request was cancelled");
  error.name = "AbortError";
  throw error;
}

export { findCompareNode, getCompareNodeName } from "../domains/netlist/compare_objects.js";

function sideValue(values, side, fallback, independent = false) {
  return independent && values && Object.hasOwn(values, side) ? values[side] : values?.[side] || fallback;
}
