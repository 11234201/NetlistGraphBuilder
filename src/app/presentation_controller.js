import { normalizeLayoutPolicy } from "../layout/layoutPolicy.js";
import { normalizeNetlistPresentationPolicy } from "../domains/netlist/netlist_presentation_policy.js";
import { createNetlistScene } from "../domains/netlist/netlist_scene.js";
import { errorMessage, readErrorField } from "../foundation/log_details.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createPresentationController({ state, elements, services }) {
  function reportRenderFailure(error, view) {
    if (readErrorField(error, "name") === "AbortError") return;
    const message = `${view === "compare" ? "Compare presentation" : "Presentation"} render failed: ${errorMessage(error)}`;
    services.logProcess("error", "render", message, { error, view, operation: "presentation-refresh" });
    services.setStatus(message);
  }
  function handleGraphSimplificationChange() {
    state.useFanoutHubs = elements.fanoutHubsInput.checked;
    rerenderActiveGraph();
  }

  function rerenderActiveGraph() {
    if (state.compare.active) services.renderCompareGraphs();
    else services.renderCurrentModuleGraph();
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
        services.setSelectedNode(selectedNodeId);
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
    services.setSelectedNode(selectedNode);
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
    const changesLayout = setting === "connectionMode";
    const currentPolicy = normalizeNetlistPresentationPolicy(state.compare.active
      ? services.compareViewSessions.readState("left").presentationPolicy : state.presentationPolicy);
    const input = changesLayout ? elements.netlistConnectionModeSelect : elements.gateSymbolModeSelect;
    const presentationPolicy = normalizeNetlistPresentationPolicy({
      ...currentPolicy,
      [setting]: mode
    });
    if (input) input.value = presentationPolicy[setting];
    if (presentationPolicy[setting] === currentPolicy[setting] && (!changesLayout || !state.compare.active ||
        ["left", "right"].every(side => services.compareViewSessions.readState(side).presentationPolicy?.connectionMode === presentationPolicy.connectionMode))) return;
    if (changesLayout && state.compare.active) {
      for (const side of ["left", "right"]) services.compareViewSessions.dispatch(side, {
        type: "presentation.policy.set", presentationPolicy: normalizeNetlistPresentationPolicy({
          ...services.compareViewSessions.readState(side).presentationPolicy, connectionMode: presentationPolicy.connectionMode
        }), changesLayout: true
      });
    } else if (state.document?.documentId && state.currentModule?.name) {
      services.singleViewSession.dispatch({
        type: "presentation.policy.set",
        presentationPolicy: { ...presentationPolicy, connectionMode: changesLayout ? presentationPolicy.connectionMode : state.presentationPolicy.connectionMode }, changesLayout
      });
    } else services.singleViewSession.importState({ presentationPolicy });
    if (state.compare.active && !changesLayout) {
      for (const side of ["left", "right"]) {
        services.compareViewSessions.dispatch(side, {
          type: "presentation.policy.set",
          presentationPolicy: normalizeNetlistPresentationPolicy({ ...presentationPolicy,
            connectionMode: services.compareViewSessions.readState(side).presentationPolicy?.connectionMode }), changesLayout
        });
      }
    }
    if (changesLayout) {
      rerenderActiveGraph();
    } else if (state.compare.active) {
      refreshComparePresentationScenes();
    } else if (state.graph) {
      state.scene = createNetlistScene(state.graph, { presentationPolicy });
      const scene = state.scene;
      services.renderGraphMount(elements.mount, state.graph, { scene: state.scene }).then((result) => {
        if (result?.cancelled) return;
        services.applyTransform();
        services.updateCalibrationControls();
      }).catch((error) => {
        if (!state.compare.active && state.scene === scene) reportRenderFailure(error, "single");
      });
    }
    services.persistSession();
    if (!changesLayout) services.setStatus(`Gate symbols: ${presentationPolicy.gateSymbolMode}`);
  }

  function refreshComparePresentationScenes() {
    const renders = [];
    const scenes = new Map();
    for (const side of ["left", "right"]) {
      const graph = state.compare.graphs[side];
      if (!graph) continue;
      const scene = createNetlistScene(graph, { presentationPolicy: services.compareViewSessions.readState(side).presentationPolicy });
      state.compare.scenes[side] = scene;
      scenes.set(side, scene);
      const mount = side === "left" ? elements.leftMount : elements.rightMount;
      renders.push(services.renderGraphMount(mount, graph, { scene }));
    }
    Promise.all(renders).then((results) => {
      if (results.some((result) => result?.cancelled)) return;
      services.applyCompareHighlights();
      services.applyCompareTransforms();
      services.updateCalibrationControls();
    }).catch((error) => {
      if (state.compare.active && [...scenes].every(([side, scene]) => state.compare.scenes[side] === scene)) {
        reportRenderFailure(error, "compare");
      }
    });
  }

  return Object.freeze({ handleGraphSimplificationChange, rerenderActiveGraph, commitLayoutSpacing, commitTimingDisplayPolicy, commitGateSymbolMode, refreshComparePresentationScenes });
}

export const presentationPorts = Object.freeze({
  historyActions: {
    "commitGateSymbolMode": "Change schematic presentation",
    "commitLayoutSpacing": "Change layout spacing"
  },
  state: [
    "compare", "currentModule", "document", "graph", "layoutPolicy", "presentationPolicy", "scene",
    "selectedNodeId", "timing", "timingDisplayPolicy", "transform", "useFanoutHubs"
  ],
  elements: [
    "fanoutHubsInput", "gateSymbolModeSelect", "netlistConnectionModeSelect", "leftMount", "mount", "rightMount"
  ],
  services: [
    "applyCompareHighlights", "applyCompareTransforms", "applyTransform", "compareViewSessions",
    "persistSession", "renderCompareGraphs", "renderCurrentModuleGraph", "renderDiagnostics",
    "renderGraphMount", "renderStats", "setSelectedNode", "setSingleLayoutPolicy", "setSingleTransform",
    "setStatus", "logProcess", "singleViewSession", "syncLayoutSpacingControls", "updateCalibrationControls"
  ]
});
