import { createWorkspaceArtifactKey, workspaceArtifactReference } from "./workspaceArtifactCache.js";
import { comparePresentationPolicy } from "./netlist_presentation_scope.js";
import { getNetlistSymbolGeometryKey } from "../domains/netlist/netlist_symbol_strategy.js";

export function createSingleWorkspaceIdentity(state, cellLibrary = null, graph = state.graph) {
  return createWorkspaceArtifactKey({
    document: [state.document?.documentId || null, state.document?.sourceRevision || 0],
    showPath: state.showPath || null,
    module: state.currentModule?.name || null,
    occurrence: state.occurrenceContext || null,
    viewMode: state.viewMode,
    roots: [state.focusedRootNodeIds || [], state.focusedRootRefs || [], state.activeFocusedRootNodeId || null],
    depths: [state.coneDepth, state.faninDepth, state.fanoutDepth],
    nodePositions: state.nodePositions,
    nodeSizes: state.nodeSizes,
    graphOverrides: state.graphOverrides,
    showAliases: state.showAliases,
    useFanoutHubs: state.useFanoutHubs,
    layout: [state.layoutProviderId, state.layoutPolicy],
    connectionMode: state.presentationPolicy?.connectionMode || "bus",
    symbolGeometry: getNetlistSymbolGeometryKey(graph, state.presentationPolicy),
    timing: [state.timing, state.timingDisplayPolicy, state.timingBadgeChoices, state.timingBadgePositions],
    cellLibrary: workspaceArtifactReference(cellLibrary),
    cellConfig: state.cellConfig
  });
}

export function createCompareWorkspaceIdentity(state, cellLibrary = null, providerId = state.layoutProviderId) {
  const bindings = Object.getOwnPropertyDescriptor(state.compare, "sourceBindings")?.value;
  return createWorkspaceArtifactKey({
    document: [state.document?.documentId || null, state.document?.sourceRevision || 0],
    ...(bindings && { snapshots: ["left", "right"].map(side => [bindings[side].document.documentId,
      bindings[side].document.sourceRevision, bindings[side].scope]) }),
    showPath: state.compare.showPath,
    modules: [state.compare.leftModuleName, state.compare.rightModuleName],
    occurrenceContexts: state.compare.occurrenceContexts || null,
    output: [state.compare.outputName, state.compare.wholeRequested],
    viewModes: state.compare.viewModes,
    roots: [state.compare.focusedRootNodeIds, state.compare.focusedRootRefs, state.compare.activeFocusedRootNodeId],
    depths: [state.coneDepth, state.faninDepth, state.fanoutDepth],
    nodePositions: state.compare.nodePositions,
    nodeSizes: state.compare.nodeSizes,
    graphOverrides: state.compare.graphOverrides,
    showAliases: state.showAliases,
    useFanoutHubs: state.useFanoutHubs,
    layout: [providerId, state.layoutPolicy],
    connectionModes: ["left", "right"].map(side => comparePresentationPolicy(state, side).connectionMode),
    symbolGeometry: ["left", "right"].map(side => getNetlistSymbolGeometryKey(state.compare.graphs?.[side], comparePresentationPolicy(state, side))),
    timing: [
      bindings ? null : state.timing,
      state.compare.sideTiming?.left || null,
      state.compare.sideTiming?.right || null,
      state.timingDisplayPolicy,
      state.compare.timingBadgeChoices,
      state.compare.timingBadgePositions
    ],
    cellLibrary: workspaceArtifactReference(cellLibrary),
    cellConfig: state.cellConfig
  });
}
