import { normalizeLayoutPolicy } from "../layout/layoutPolicy.js";
import { normalizeNetlistPresentationPolicy } from "../domains/netlist/netlist_presentation_policy.js";
import { activePresentationPolicy } from "./netlist_presentation_scope.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createPresentationController({ state, elements, services, syncTiming = () => {} }) {
  let pendingPresentation = null;
  function stageSetting(input, commit, sync, activityOptions) {
    const apply = () => { commit(); sync(); };
    if (!state.currentModule) { apply(); services.persistSession(); return; }
    return rerenderActiveGraph({
      activityOptions, viewCandidate: { [state.compare.active ? "compare" : "single"]: input, commit: apply },
      onCancelled: sync, onFailed: sync
    });
  }

  function handleGraphSimplificationChange() {
    const useFanoutHubs = elements.fanoutHubsInput.checked;
    return stageSetting({ useFanoutHubs }, () => { state.useFanoutHubs = useFanoutHubs; },
      () => { elements.fanoutHubsInput.checked = state.useFanoutHubs; },
      { operation: "view.hubs", title: "Updating fanout hubs", targetId: "fanoutHubsInput" });
  }

  function rerenderActiveGraph(options) {
    return state.compare.active ? services.renderCompareGraphs(options) : services.renderCurrentModuleGraph(options);
  }

  function commitLayoutSpacing(key, value) {
    if (key !== "cellSpacing") throw Object.assign(new Error("Only cell spacing is supported"), { code: "INVALID_ARGUMENT" });
    const layoutPolicy = normalizeLayoutPolicy({
      ...state.layoutPolicy,
      spacing: { ...state.layoutPolicy.spacing, [key]: value }
    });
    return stageSetting({ layoutPolicy }, () => services.setSingleLayoutPolicy(layoutPolicy),
      () => services.syncLayoutSpacingControls(),
      { operation: "layout.spacing", title: "Changing cell spacing to " + value + "px", targetId: "cellSpacingInput" });
  }

  function commitTimingDisplayPolicy(policy) {
    const commit = () => {
      state.timingDisplayPolicy = policy;
      // Single persists on graph commit. Compare also updates this global
      // preference, even when both reports are side-specific.
      if (state.compare.active && state.currentModule) services.persistSession();
    };
    if (!state.timing && !state.compare.active) { commit(); services.persistSession(); return; }
    return stageSetting({ timingDisplayPolicy: policy }, commit, syncTiming,
      { operation: "view.timing", title: "Updating timing badges", targetId: "timingMetricSelect" });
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
      activityOptions: { operation: "view.symbols", title: "Updating gate symbols", targetId: "gateSymbolModeSelect" },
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
      activityOptions: { operation: "view.connections", title: "Updating connections", targetId: "netlistConnectionModeSelect" },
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
    "fullGraph", "graph", "selectedNodeId", "timing", "timingDisplayPolicy", "useFanoutHubs"
  ],
  elements: [
    "fanoutHubsInput", "gateSymbolModeSelect", "netlistConnectionModeSelect"
  ],
  services: [
    "applyTransform", "compareViewSessions",
    "persistSession", "renderCompareGraphs", "renderCurrentModuleGraph",
    "setSelectedNode", "setSingleLayoutPolicy",
    "setStatus", "singleViewSession", "syncLayoutSpacingControls"
  ]
});
