import { createProviderTimingPresentation } from "../application/provider_timing_presentation.js";
import { projectProviderTiming } from "../domains/netlist/provider_timing_projection.js";
import { createNetlistScene } from "../domains/netlist/netlist_scene.js";
import { activePresentationPolicy, comparePresentationPolicy } from "./netlist_presentation_scope.js";
import { ProviderDtoError } from "../contracts/data_provider.js";
import { deriveTimingDataset } from "../timing/timing_freshness.js";
import { readNetlistViewSource } from "./compare_source_scope.js";
import { providerProjectionForGraph, rememberProviderProjection } from "../domains/netlist/provider_source_registry.js";

// Purpose-named legacy projection and state-command bridge. Scheduling lives in
// application/, while this adapter owns only existing state and host fields.
export function createProviderTimingCommands({ state, getElements, services, actions, presentation, identity, compute, mounted = () => {},
  readCompareSource = side => readNetlistViewSource(state, side) }) {
  const scopeKey = side => { const source = readCompareSource(side);
    return JSON.stringify([source.document?.documentId, source.document?.sourceRevision, source.scope.moduleName,
      source.scope.rootModuleName, source.scope.occurrencePath, state.compare.active]); };
  function read(scope) {
    const side = scope.side === "A" ? "left" : scope.side === "B" ? "right" : scope.side || null;
    if (side && !["left", "right"].includes(side)) throw new ProviderDtoError("$.side", "invalid timing view");
    const source = readCompareSource(side), document = source.document;
    if (!document?.model.provider || scope.documentId && scope.documentId !== document.documentId ||
        (scope.documentRevision ?? scope.sourceRevision) && (scope.documentRevision ?? scope.sourceRevision) !== document.sourceRevision) return null;
    const unitId = source.scope.moduleName;
    const occurrence = { rootModuleName: source.scope.rootModuleName, occurrencePath: source.scope.occurrencePath };
    if (!unitId || scope.moduleName && scope.moduleName !== unitId || scope.rootModuleName &&
        scope.rootModuleName !== (occurrence?.rootModuleName || unitId) || scope.occurrencePath &&
        JSON.stringify(scope.occurrencePath) !== JSON.stringify(occurrence?.occurrencePath || [])) return null;
    const fullGraph = side ? state.compare.fullGraphs[side] : state.fullGraph;
    const autoGraph = side ? state.compare.autoGraphs[side] : state.autoGraph;
    const graph = side ? state.compare.graphs[side] : state.graph;
    return { document, modules: source.modules, side, unitId, sessionId: side ? `compare:${side}` : "single:primary", occurrence,
      key: scopeKey(side), fullGraph, autoGraph, graph, presentationPolicy: side ? comparePresentationPolicy(state, side) : activePresentationPolicy(state),
      // A lazy directory has no drawable timing targets. Install the data
      // immediately so the first navigation can use it without competing
      // with a timing Worker for the same presentation generation.
      displayed: Boolean(side) === state.compare.active && Boolean(graph && fullGraph && graph.moduleName === unitId) &&
        !(document.model.lazy && graph.view?.mode === "search-first"),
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
      const projection = providerProjectionForGraph(capture.fullGraph);
      if (projection) {
        rememberProviderProjection(workspace.fullGraph, projection);
        rememberProviderProjection(workspace.graph, projection);
      }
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
  return createProviderTimingPresentation({ read, asynchronous: Boolean(compute?.timing),
    isCurrent: capture => readCompareSource(capture.side).document === capture.document && scopeKey(capture.side) === capture.key && (capture.side ? state.compare.graphs[capture.side] : state.graph) ===
      (capture.installedGraph || capture.graph),
    begin: capture => {
      if (!capture.side) capture.renderRequest = services.renderGeneration.begin();
      return capture.side ? services.compareViewSessions.beginComputation(capture.side) : services.singleViewSession.beginComputation();
    },
    cancelSession: id => services.workspaceJobs.cancelSession(id), execute: options => services.workspaceExecution.execute(options),
    project(capture, dataset, signal, onProgress) {
      const { fullGraph, autoGraph, graph, presentationPolicy, side } = capture;
      const timingOptions = { current: capture.document.model.provider,
        moduleLibrary: capture.modules, occurrenceRootModuleName: capture.occurrence?.rootModuleName,
        occurrencePath: capture.occurrence?.occurrencePath || [], displayPolicy: state.timingDisplayPolicy,
        badgeChoices: capture.side ? state.compare.timingBadgeChoices[capture.side] : state.timingBadgeChoices,
        badgePositions: capture.side ? state.compare.timingBadgePositions[capture.side] : state.timingBadgePositions };
      if (compute?.timing) return compute.timing({ fullGraph, autoGraph, graph, dataset, timingOptions, presentationPolicy,
        side, signal, onProgress });
      onProgress?.({ phase: "timing", detail: "Matching live timing" });
      const workspace = projectProviderTiming({ fullGraph, autoGraph, graph }, dataset, timingOptions);
      return { ...workspace, scene: createNetlistScene(workspace.graph, { presentationPolicy }) };
    },
    prepare: (capture, workspace, current, signal, commit, onProgress) => {
      onProgress?.({ phase: "render", detail: "Rendering live timing" });
      return presentation.stage([{ target: capture.target, workspace }], current, undefined,
        { signal, onProgress, renderSignal: capture.renderRequest?.signal, commitState: commit, context: { operation: "provider.timing.present" } });
    },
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
        documentRevision: capture.document?.sourceRevision || capture.documentRevision || capture.sourceRevision,
        side: capture.side, moduleName: capture.unitId || capture.moduleName, ...details, error
      }, { onlyIfUnreported: true }); } catch { /* Logging cannot mask the original failure. */ }
    }
  });
}
