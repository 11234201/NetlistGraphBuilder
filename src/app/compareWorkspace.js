import { alignModulePorts, compareModules } from "../analysis/moduleCompare.js";
import { normalizeFocusedRootNodeIds } from "./focusedViewPolicy.js";
import { buildModuleFullGraph, buildModuleWorkspace, canRefreshWorkspaceScene, refreshWorkspaceScene } from "./moduleWorkspace.js";
import { shouldUseSearchFirst } from "./graphWorkspace.js";
import { workspaceArtifactReference } from "./workspaceArtifactCache.js";
import { scopedPresentationPolicy } from "./netlist_presentation_scope.js";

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

export function prepareComparePresentation({ candidate, currentPolicies, reusableWorkspace }) {
  const policies = candidate ? Object.fromEntries(Object.entries(currentPolicies).map(([side, current]) => [side,
    candidate.presentationPolicies?.[side] || scopedPresentationPolicy(candidate.presentationPolicy, current)])) : currentPolicies;
  const reusableSides = reusableWorkspace ? Object.keys(policies).filter(side => canRefreshWorkspaceScene(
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
  return {
    fullGraphs: prepared.fullGraphs,
    autoGraphs: { left: left.autoGraph, right: right.autoGraph },
    graphs: { left: left.graph, right: right.graph },
    scenes: { left: left.scene, right: right.scene },
    analysis: reusableGraphs ? analysis : analyze(leftModule, rightModule, prepared.fullGraphs.left, prepared.fullGraphs.right)
  };
}

export function prepareCompareWorkspace(options = {}) {
  const {
    leftModule,
    rightModule,
    showAliases = false,
    timing = null,
    sideTiming = null,
    timingDisplayPolicy = null,
    timingBadgeChoices = {},
    timingBadgePositions = {},
    graphOverrides = { left: null, right: null },
    cellConfig = null,
    cellLibrary = null,
    focusedRootNodeIds = { left: [], right: [] },
    activeFocusedRootNodeId = { left: null, right: null },
    moduleLibrary = [],
    searchFirstThreshold = 500,
    forceWhole = false,
    artifactCache = null,
    artifactIdentity = null,
    signal = null
  } = options;
  throwIfAborted(signal);
  const leftTiming = sideValue(sideTiming, "left", timing, options.independentTiming);
  const rightTiming = sideValue(sideTiming, "right", timing, options.independentTiming);
  const fullGraphs = {
    left: buildModuleFullGraph({
      module: leftModule,
      showAliases, timing: leftTiming, timingDisplayPolicy,
      timingBadgeChoices: timingBadgeChoices.left || timingBadgeChoices,
      timingBadgePositions: timingBadgePositions.left || timingBadgePositions,
      graphOverrides: graphOverrides.left,
      cellConfig,
      cellLibrary,
      builtinCellRecognition: options.builtinCellRecognition,
      preserveLegacyProjection: options.preserveLegacyProjection,
      connectionMode: (options.presentationPolicies?.left || options.presentationPolicy)?.connectionMode,
      layoutProvider: options.layoutProvider,
      moduleLibrary: options.sideModuleLibraries?.left || moduleLibrary,
      occurrenceRootModuleName: options.occurrenceContexts?.left?.rootModuleName,
      occurrencePath: options.occurrenceContexts?.left?.occurrencePath,
      artifactCache,
      artifactIdentity: artifactIdentity && { ...(options.sideArtifactIdentities?.left || artifactIdentity), sessionId: "compare:left", unitId: leftModule?.name }
    }),
    right: buildModuleFullGraph({
      module: rightModule,
      showAliases, timing: rightTiming, timingDisplayPolicy,
      timingBadgeChoices: timingBadgeChoices.right || timingBadgeChoices,
      timingBadgePositions: timingBadgePositions.right || timingBadgePositions,
      graphOverrides: graphOverrides.right,
      cellConfig,
      cellLibrary,
      builtinCellRecognition: options.builtinCellRecognition,
      preserveLegacyProjection: options.preserveLegacyProjection,
      connectionMode: (options.presentationPolicies?.right || options.presentationPolicy)?.connectionMode,
      layoutProvider: options.layoutProvider,
      moduleLibrary: options.sideModuleLibraries?.right || moduleLibrary,
      occurrenceRootModuleName: options.occurrenceContexts?.right?.rootModuleName,
      occurrencePath: options.occurrenceContexts?.right?.occurrencePath,
      artifactCache,
      artifactIdentity: artifactIdentity && { ...(options.sideArtifactIdentities?.right || artifactIdentity), sessionId: "compare:right", unitId: rightModule?.name }
    })
  };
  const alignedPorts = alignModulePorts(leftModule, rightModule);
  for (const side of ["left", "right"]) {
    const graph = fullGraphs[side];
    const key = { stage: "compare-port-order", graph: workspaceArtifactReference(graph), ports: alignedPorts.map((port) => port.name) };
    let aligned = artifactCache?.get(key);
    if (!aligned) {
      aligned = { ...graph, nodes: graph.nodes.map((node) => ({ ...node })) };
      alignPortNodeOrder({ [side]: aligned }, alignedPorts);
      artifactCache?.put(key, aligned, { documentId: artifactIdentity?.documentId, sessionId: `compare:${side}` });
    }
    fullGraphs[side] = aligned;
  }
  throwIfAborted(signal);

  const workspaceInputs = resolveCompareWorkspaceInputs({
    leftModule,
    rightModule,
    fullGraphs,
    outputName: options.outputName,
    coneDepth: options.coneDepth,
    faninDepth: options.faninDepth,
    fanoutDepth: options.fanoutDepth,
    focusedRootNodeIds,
    activeFocusedRootNodeId,
    viewModes: options.viewModes,
    searchFirstThreshold: options.searchFirstThreshold,
    forceWhole: options.forceWhole
  });
  for (const side of ["left", "right"]) {
    if (options.showPath?.[side]?.enabled && workspaceInputs[side]?.viewMode === "search-first") workspaceInputs[side] = { viewMode: "whole" };
  }
  return { fullGraphs, workspaceInputs };
}

export function buildCompareSideWorkspace(options = {}) {
  const {
    side,
    module,
    fullGraph,
    workspaceInput = {},
    layoutProvider,
    layoutPolicy,
    presentationPolicy = null,
    nodePositions = { left: new Map(), right: new Map() },
    nodeSizes = { left: new Map(), right: new Map() },
    useFanoutHubs = true,
    artifactCache = null,
    artifactIdentity = null,
    signal = null,
    sideSignal = null,
    onSideStatus = () => {}
  } = options;
  const activeSignal = sideSignal || signal;
  throwIfAborted(signal);
  throwIfAborted(activeSignal);
  onSideStatus(side, "loading", { moduleName: module?.name || null });
  try {
    const result = buildModuleWorkspace({
      module,
      document: options.sideDocuments?.[side] || options.document,
      moduleLibrary: options.sideModuleLibraries?.[side] || options.moduleLibrary,
      preparedFullGraph: fullGraph,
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
      layoutProvider,
      layoutPolicy,
      presentationPolicy: options.presentationPolicies?.[side] || presentationPolicy,
      nodePositions: nodePositions[side],
      nodeSizes: nodeSizes[side],
      useFanoutHubs,
      artifactCache,
      artifactIdentity: artifactIdentity && { ...(options.sideArtifactIdentities?.[side] || artifactIdentity), sessionId: `compare:${side}`, unitId: module?.name },
      ...workspaceInput,
      legacyJoinPlacement: options.legacyJoinPlacements?.[side] === true,
      showPath: options.showPath?.[side],
      signal: activeSignal,
      onProgress: options.onProgress,
      jobId: options.jobId,
      onSceneFailure: options.onSceneFailure
    });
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

export function resolveCompareWorkspaceInputs({
  leftModule,
  rightModule,
  fullGraphs,
  outputName = null,
  coneDepth = 3,
  faninDepth = coneDepth,
  fanoutDepth = coneDepth,
  focusedRootNodeIds = { left: [], right: [] },
  activeFocusedRootNodeId = { left: null, right: null },
  viewModes = {},
  searchFirstThreshold = 500,
  forceWhole = false
}) {
  const workspaceInputs = {};
  for (const side of ["left", "right"]) {
    if (viewModes[side] === "hierarchy-overview") {
      workspaceInputs[side] = { viewMode: "hierarchy-overview" };
      continue;
    }
    const rootNodeIds = normalizeRootNodeIds(focusedRootNodeIds?.[side]);
    if (rootNodeIds.length > 0 || viewModes[side] === "focused") {
      workspaceInputs[side] = {
        viewMode: "focused",
        focusedRootNodeIds: rootNodeIds,
        activeFocusedRootNodeId: activeFocusedRootNodeId?.[side] || rootNodeIds[0],
        faninDepth,
        fanoutDepth
      };
      continue;
    }
    if (outputName) {
      const outputNodeId = findCompareNode(fullGraphs[side], "port", outputName, "output")?.id;
      workspaceInputs[side] = {
        viewMode: "fanin",
        coneRootNodeId: outputNodeId,
        coneDepth,
        faninDepth: coneDepth,
        fanoutDepth: 0
      };
    } else if (!forceWhole && shouldUseSearchFirst(side === "left" ? leftModule : rightModule, searchFirstThreshold)) {
      workspaceInputs[side] = { viewMode: "search-first" };
    }
  }
  return workspaceInputs;
}

function normalizeRootNodeIds(value) {
  return normalizeFocusedRootNodeIds(value);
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

function alignPortNodeOrder(graphs, alignedPorts) {
  alignedPorts.forEach((port, order) => {
    for (const graph of Object.values(graphs)) {
      for (const kind of ["input", "output"]) {
        const node = findCompareNode(graph, "port", port.name, kind);
        if (node) {
          node.order = order;
        }
      }
    }
  });
}
import { findCompareNode } from "../domains/netlist/compare_objects.js";

function sideValue(values, side, fallback, independent = false) {
  return independent && values && Object.hasOwn(values, side) ? values[side] : values?.[side] || fallback;
}
