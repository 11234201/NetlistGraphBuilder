import { createProviderTimingPresentation } from "../application/provider_timing_presentation.js";
import { projectProviderTiming } from "../domains/netlist/provider_timing_projection.js";
import { createNetlistScene } from "../domains/netlist/netlist_scene.js";
import { activePresentationPolicy, comparePresentationPolicy } from "./netlist_presentation_scope.js";
import { ProviderDtoError } from "../contracts/data_provider.js";
import { deriveTimingDataset } from "../timing/timing_freshness.js";

// Purpose-named legacy projection and state-command bridge. Scheduling lives in
// application/, while this adapter owns only existing state and host fields.
export function createProviderTimingCommands({ state, getElements, services, actions, presentation, identity, mounted = () => {} }) {
  const scopeKey = side => JSON.stringify([state.document?.documentId, state.document?.sourceRevision,
    side ? state.compare[side + "ModuleName"] : state.currentModule?.name,
    side ? state.compare.occurrenceContexts[side] : state.occurrenceContext, state.compare.active]);
  function read(scope) {
    const side = scope.side === "A" ? "left" : scope.side === "B" ? "right" : scope.side || null;
    if (side && !["left", "right"].includes(side)) throw new ProviderDtoError("$.side", "invalid timing view");
    const document = state.document;
    if (!document?.model.provider || scope.documentId && scope.documentId !== document.documentId ||
        (scope.documentRevision ?? scope.sourceRevision) && (scope.documentRevision ?? scope.sourceRevision) !== document.sourceRevision) return null;
    const unitId = side ? state.compare[side + "ModuleName"] : state.currentModule?.name;
    const occurrence = side ? state.compare.occurrenceContexts[side] : state.occurrenceContext;
    if (!unitId || scope.moduleName && scope.moduleName !== unitId || scope.rootModuleName &&
        scope.rootModuleName !== (occurrence?.rootModuleName || unitId) || scope.occurrencePath &&
        JSON.stringify(scope.occurrencePath) !== JSON.stringify(occurrence?.occurrencePath || [])) return null;
    const fullGraph = side ? state.compare.fullGraphs[side] : state.fullGraph;
    const autoGraph = side ? state.compare.autoGraphs[side] : state.autoGraph;
    const graph = side ? state.compare.graphs[side] : state.graph;
    return { document, side, unitId, sessionId: side ? `compare:${side}` : "single:primary", occurrence,
      key: scopeKey(side), fullGraph, autoGraph, graph, presentationPolicy: side ? comparePresentationPolicy(state, side) : activePresentationPolicy(state),
      displayed: Boolean(side) === state.compare.active && Boolean(graph && fullGraph && graph.moduleName === unitId),
      identityCurrent: (side ? state.compare.workspaceIdentity : state.singleWorkspaceIdentity) === identity(side),
      target: side ? getElements()[side + "Mount"] : getElements().mount };
  }
  function commitData(capture, dataset) {
    if (dataset && dataset.providerBinding?.designId !== capture.document.model.provider.designId)
      throw new ProviderDtoError("$.providerBinding.designId", "timing belongs to another Provider design");
    const effective = dataset?.allowCriticalHighlight === false ? dataset : deriveTimingDataset(dataset,
      capture.document.model.provider, { moduleName: capture.unitId,
        rootModuleName: capture.occurrence?.rootModuleName || capture.unitId,
        occurrencePath: capture.occurrence?.occurrencePath || [] });
    if (capture.side) state.compare.sideTiming = { ...state.compare.sideTiming, [capture.side]: effective };
    else state.timing = effective;
  }
  function commitState(capture, workspace, dataset) {
    const side = capture.side, owner = side ? state.compare : state;
    const keys = side ? ["sideTiming", "fullGraphs", "autoGraphs", "graphs", "scenes", "workspaceIdentity"] :
      ["timing", "fullGraph", "autoGraph", "graph", "scene", "singleWorkspaceIdentity"];
    const previous = Object.fromEntries(keys.map(key => [key, owner[key]]));
    const restore = () => { Object.assign(owner, previous); delete capture.installedGraph; };
    try {
      commitData(capture, workspace.timing);
      if (side) {
        for (const [key, value] of [["fullGraphs", workspace.fullGraph], ["autoGraphs", workspace.autoGraph], ["graphs", workspace.graph], ["scenes", workspace.scene]])
          owner[key] = { ...owner[key], [side]: value };
        owner.workspaceIdentity = capture.identityCurrent ? identity(side) : null;
      } else {
        Object.assign(state, { fullGraph: workspace.fullGraph, autoGraph: workspace.autoGraph, graph: workspace.graph, scene: workspace.scene });
        state.singleWorkspaceIdentity = capture.identityCurrent ? identity(null) : null;
      }
      capture.installedGraph = workspace.graph;
      return restore;
    } catch (error) { restore(); throw error; }
  }
  return createProviderTimingPresentation({ read,
    isCurrent: capture => state.document === capture.document && scopeKey(capture.side) === capture.key && (capture.side ? state.compare.graphs[capture.side] : state.graph) ===
      (capture.installedGraph || capture.graph),
    begin: capture => {
      if (!capture.side) capture.renderRequest = services.renderGeneration.begin();
      return capture.side ? services.compareViewSessions.beginComputation(capture.side) : services.singleViewSession.beginComputation();
    },
    cancelSession: id => services.workspaceJobs.cancelSession(id), execute: options => services.workspaceExecution.execute(options),
    project(capture, dataset) {
      const workspace = projectProviderTiming({ fullGraph: capture.fullGraph, autoGraph: capture.autoGraph, graph: capture.graph }, dataset,
        { current: capture.document.model.provider,
        moduleLibrary: state.design.modules, occurrenceRootModuleName: capture.occurrence?.rootModuleName,
        occurrencePath: capture.occurrence?.occurrencePath || [], displayPolicy: state.timingDisplayPolicy,
        badgeChoices: capture.side ? state.compare.timingBadgeChoices[capture.side] : state.timingBadgeChoices,
        badgePositions: capture.side ? state.compare.timingBadgePositions[capture.side] : state.timingBadgePositions });
      return { ...workspace, scene: createNetlistScene(workspace.graph, { presentationPolicy: capture.presentationPolicy }) };
    },
    prepare: (capture, workspace, current, signal, commit) => presentation.stage([{ target: capture.target, workspace }], current, undefined,
      { signal, renderSignal: capture.renderRequest?.signal, commitState: commit, context: { operation: "provider.timing.present" } }),
    commitState, commitDataOnly: commitData,
    afterCommit(capture) {
      mounted(capture.target);
      actions.renderStats(); actions.updateViewControls();
      if (capture.side) { actions.applyCompareTransforms(); actions.applyCompareHighlights(); actions.refreshCompareSelection(); }
      else {
        actions.applyTransform();
        if (state.selectedNet) actions.renderNetSelection(state.selectedNet);
        else actions.renderSelection(state.graph?.nodes?.find(node => node.id === state.selectedNodeId) || null);
      }
    },
    reportFailure(error, capture, details = {}) {
      if (error?.name === "AbortError" || error?.code === "CANCELLED") return;
      try { services.logProcess(details.committed ? "warning" : "error", "timing", "Provider timing presentation failed", {
        operation: "provider.timing.present", code: "timing.provider-presentation-failed",
        documentId: capture.document?.documentId || capture.documentId,
        documentRevision: capture.document?.sourceRevision || capture.documentRevision,
        side: capture.side, moduleName: capture.unitId, ...details, error
      }, { onlyIfUnreported: true }); } catch { /* Logging cannot mask the original failure. */ }
    }
  });
}
