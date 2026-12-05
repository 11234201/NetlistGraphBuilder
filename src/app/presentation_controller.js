import { normalizeLayoutPolicy } from "../layout/layoutPolicy.js";
import { normalizeNetlistPresentationPolicy } from "../domains/netlist/netlist_presentation_policy.js";
import { retainedSingleNodeSelection } from "./selection_restore.js";
import { activePresentationPolicy } from "./netlist_presentation_scope.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createPresentationController({ state, elements, services }) {
  let pendingPresentation = null;
  function handleGraphSimplificationChange() {
    state.useFanoutHubs = elements.fanoutHubsInput.checked;
    rerenderActiveGraph();
  }

  function rerenderActiveGraph(options) {
    if (state.compare.active) services.renderCompareGraphs(options);
    else services.renderCurrentModuleGraph(options);
  }

  function commitLayoutSpacing(key, value) {
    services.setSingleLayoutPolicy(normalizeLayoutPolicy({
      ...state.layoutPolicy,
      spacing: { ...state.layoutPolicy.spacing, [key]: value }
    }));
    services.syncLayoutSpacingControls();
    services.persistSession();
    if (!state.currentModule) return;

    if (key === "wireLanePitch" && state.compare.active) {
      services.renderCompareGraphs();
      services.renderStats();
      services.setStatus(`Wire spacing: ${value}px`);
      return;
    }

    if (key === "cellSpacing") {
      const selectedNodeId = state.selectedNodeId;
      const previousTransform = { ...state.transform };
      rerenderActiveGraph();
      if (!state.compare.active) {
        services.setSingleTransform(previousTransform);
        services.setSelectedNode(selectedNodeId, undefined, retainedSingleNodeSelection(
          services.singleViewSession, state.fullGraph, state.graph, selectedNodeId));
        services.applyTransform();
      }
      services.setStatus(`Cell spacing: ${value}px`);
      return;
    }

    const previousTransform = { ...state.transform };
    services.renderCurrentModuleGraph();
    services.setSingleTransform(previousTransform);
    services.renderStats();
    services.renderDiagnostics();
    const selectedNode = state.selectedNodeId;
    services.setSelectedNode(selectedNode, undefined, retainedSingleNodeSelection(
      services.singleViewSession, state.fullGraph, state.graph, selectedNode));
    services.applyTransform();
    services.setStatus(`Wire spacing: ${value}px`);
  }

  function commitTimingDisplayPolicy(policy) {
    state.timingDisplayPolicy = policy;
    services.persistSession();
    if (state.timing && state.currentModule) rerenderActiveGraph();
    const metric = policy.metrics.length === 0
      ? "none"
      : (policy.metrics.length >= 3 ? "all" : (policy.metrics[0] === "slack" ? "worst slack" : policy.metrics[0]));
    const thresholdText = Number.isFinite(policy.threshold) ? ` (threshold ${policy.threshold})` : "";
    services.setStatus(`Timing: ${metric}${thresholdText}`);
  }

  function commitGateSymbolMode(mode, setting = "gateSymbolMode") {
    const supersedingSymbols = Boolean(pendingPresentation);
    pendingPresentation?.abort();
    pendingPresentation = null;
    syncPresentationControls();
    if (setting === "connectionMode") return commitConnectionMode(mode);
    const previous = normalizeNetlistPresentationPolicy(state.presentationPolicy);
    const presentationPolicy = normalizeNetlistPresentationPolicy({ ...previous, gateSymbolMode: mode });
    const input = elements.gateSymbolModeSelect;
    input.value = presentationPolicy.gateSymbolMode;
    if (presentationPolicy.gateSymbolMode === previous.gateSymbolMode) {
      if (supersedingSymbols) services.setStatus(`Gate symbols: ${previous.gateSymbolMode}`);
      return;
    }
    if (!state.document?.documentId || !state.currentModule?.name) {
      services.singleViewSession.importState({ presentationPolicy });
      services.persistSession();
      return;
    }

    const request = new AbortController();
    pendingPresentation = request;
    const finish = () => {
      if (pendingPresentation !== request) return;
      pendingPresentation = null;
      syncPresentationControls();
    };
    const done = () => {
      finish();
      services.setStatus(`Gate symbols: ${presentationPolicy.gateSymbolMode}`);
    };
    rerenderActiveGraph({
      signal: request.signal,
      presentationCandidate: {
        presentationPolicy,
        isCurrent: () => pendingPresentation === request && !request.signal.aborted,
        commit: () => {
          services.singleViewSession.dispatch({ type: "presentation.policy.set", presentationPolicy,
            // The new geometry is already prepared for the current view.
            changesLayout: false });
          services.persistSession();
        }
      },
      onRendered: done,
      onCommitted: done,
      onCancelled: finish,
      onFailed: finish
    });
  }

  function commitConnectionMode(mode) {
    const policies = state.compare.active
      ? ["left", "right"].map(side => [side, services.compareViewSessions.readState(side).presentationPolicy])
      : [[null, state.presentationPolicy]];
    const connectionMode = normalizeNetlistPresentationPolicy({ connectionMode: mode }).connectionMode;
    if (elements.netlistConnectionModeSelect) elements.netlistConnectionModeSelect.value = connectionMode;
    if (policies.every(([, policy]) => policy?.connectionMode === connectionMode)) return;
    const proposed = policies.map(([side, policy]) => [side, normalizeNetlistPresentationPolicy({ ...policy, connectionMode })]);
    const commit = () => {
      for (const [side, presentationPolicy] of proposed) {
        const command = { type: "presentation.policy.set", presentationPolicy, changesLayout: false };
        if (side) services.compareViewSessions.dispatch(side, command);
        else if (state.document?.documentId && state.currentModule?.name) services.singleViewSession.dispatch(command);
        else services.singleViewSession.importState({ presentationPolicy });
      }
      services.persistSession();
    };
    if (!state.document?.documentId || !state.currentModule?.name) { commit(); return; }
    const request = new AbortController();
    pendingPresentation = request;
    const finish = () => {
      if (pendingPresentation !== request) return;
      pendingPresentation = null;
      syncPresentationControls();
    };
    rerenderActiveGraph({
      signal: request.signal,
      presentationCandidate: {
        setting: "connectionMode", presentationPolicy: proposed[0][1],
        ...(state.compare.active ? { presentationPolicies: Object.fromEntries(proposed) } : {}),
        isCurrent: () => pendingPresentation === request && !request.signal.aborted,
        commit
      },
      onRendered: finish, onCommitted: finish, onCancelled: finish, onFailed: finish
    });
  }

  function syncPresentationControls() {
    const policy = activePresentationPolicy(state);
    if (elements.gateSymbolModeSelect) elements.gateSymbolModeSelect.value = policy.gateSymbolMode;
    if (elements.netlistConnectionModeSelect) elements.netlistConnectionModeSelect.value = policy.connectionMode;
  }

  return Object.freeze({ handleGraphSimplificationChange, rerenderActiveGraph, commitLayoutSpacing, commitTimingDisplayPolicy, commitGateSymbolMode });
}

export const presentationPorts = Object.freeze({
  historyActions: {
    "commitGateSymbolMode": "Change schematic presentation",
    "commitLayoutSpacing": "Change layout spacing"
  },
  state: [
    "compare", "currentModule", "document", "layoutPolicy", "presentationPolicy",
    "fullGraph", "graph", "selectedNodeId", "timing", "timingDisplayPolicy", "transform", "useFanoutHubs"
  ],
  elements: [
    "fanoutHubsInput", "gateSymbolModeSelect", "netlistConnectionModeSelect"
  ],
  services: [
    "applyTransform", "compareViewSessions",
    "persistSession", "renderCompareGraphs", "renderCurrentModuleGraph", "renderDiagnostics",
    "renderStats", "setSelectedNode", "setSingleLayoutPolicy", "setSingleTransform",
    "setStatus", "singleViewSession", "syncLayoutSpacingControls"
  ]
});
