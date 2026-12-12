import { warnLegacyCollapse } from "./legacy_display_options.js";
import { getSessionLayoutProviderId, getSessionLayoutProviderMigration, getSessionTimingDisplayPolicy } from "./sessionState.js";
import { normalizeNetlistPresentationPolicy } from "../domains/netlist/netlist_presentation_policy.js";
import { writeProcessLogSafely } from "./processLog.js";
import { scopedPresentationPolicy } from "./netlist_presentation_scope.js";
import { normalizeLegacyNetlistLayoutPolicy } from "../layout/layoutPolicy.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createPreferencesController({ state, elements, services }) {
  const migratedSessions = new WeakSet();
  const warnedTimingSessions = new WeakSet();
  function applySessionPreferences(session) {
    if (session) {
      services.singleViewSession.importQuery({
        coneDepth: services.clamp(Number(session.coneDepth) || 3, 1, 99),
        faninDepth: Number.isFinite(Number(session.faninDepth)) ? Number(session.faninDepth) : 3,
        fanoutDepth: Number.isFinite(Number(session.fanoutDepth)) ? Number(session.fanoutDepth) : 3
      });
      // Navigation is imported with its document by loadDesign, not preferences.
      state.showAliases = Boolean(session.showAliases);
      state.layoutProviderId = getSessionLayoutProviderId(session);
      state.layoutFallbackFromProviderId = null;
      const migration = getSessionLayoutProviderMigration(session);
      if (migration && !migratedSessions.has(session)) {
        migratedSessions.add(session);
        writeProcessLogSafely(services.logProcess, "info", "persistence", "Stored layout provider migrated to AnchorLayered", {
          operation: "layout.provider-preference.migrate", code: "layout.provider-preference-migrated",
          ...migration, moduleName: session.moduleName, documentId: session.documentId
        });
      }
      state.useFanoutHubs = session.useFanoutHubs !== false;
      warnLegacyCollapse(session, services.logProcess, "session.restore");
      services.singleViewSession.importState({ presentationPolicy: normalizeNetlistPresentationPolicy(session.presentationPolicy) });
      for (const side of ["left", "right"]) services.compareViewSessions?.importState(side, {
        presentationPolicy: scopedPresentationPolicy(state.presentationPolicy, session.comparePresentationPolicies?.[side] || session.presentationPolicy)
      });
      services.setSingleLayoutPolicy(normalizeLegacyNetlistLayoutPolicy(session.layoutPolicy));
      state.timingDisplayPolicy = getSessionTimingDisplayPolicy(session);
      if (Number.isFinite(state.timingDisplayPolicy.pendingThreshold) && !warnedTimingSessions.has(session)) {
        warnedTimingSessions.add(session);
        writeProcessLogSafely(services.logProcess, "warning", "persistence",
          "Unknown unit for saved timing threshold. Using 0 ns until confirmed in Settings → Timing.", {
            operation: "session.restore", code: "timing.threshold-unit-unconfirmed",
            moduleName: session.moduleName, documentId: session.documentId,
            pendingThreshold: state.timingDisplayPolicy.pendingThreshold, thresholdNs: 0
          });
      }
    }
    elements.coneDepthInput.value = String(state.coneDepth);
    elements.faninDepthInput.value = String(state.faninDepth);
    elements.fanoutDepthInput.value = String(state.fanoutDepth);
    elements.gateSymbolModeSelect.value = state.presentationPolicy.gateSymbolMode;
    if (elements.netlistConnectionModeSelect) elements.netlistConnectionModeSelect.value = state.presentationPolicy.connectionMode;
    syncLayoutSpacingControls();
    services.timingDisplayController.sync();
  }

  function syncLayoutSpacingControls() {
    services.layoutSpacingController.sync();
  }

  return Object.freeze({ applySessionPreferences, syncLayoutSpacingControls });
}

export const preferencesPorts = Object.freeze({
  state: [
    "activeFocusedRootNodeId", "activeSearchResult", "autoGraph", "compare",
    "compareWorkspaces", "coneDepth", "coneRootNodeId", "currentModule", "currentSource",
    "currentSourceLabel", "document", "faninDepth", "fanoutDepth",
    "focusedRootNodeIds", "focusedRootRefs", "fullGraph", "graph", "graphOverrides",
    "layoutFallbackFromProviderId", "layoutPolicy", "layoutProviderId", "moduleWorkspaces",
    "nodePositions", "nodeSizes", "occurrenceContext", "presentationPolicy", "restoringViewHistory",
    "scene", "searchQuery", "searchResults", "selectedNet", "selectedNodeId", "showAliases",
    "sourceIdentity", "timing", "timingBadgeChoices", "timingBadgePositions", "timingDisplayPolicy",
    "transform", "useFanoutHubs", "viewHistory", "viewMode", "workspaceArtifactCache"
  ],
  elements: [
    "coneDepthInput", "faninDepthInput", "fanoutDepthInput", "gateSymbolModeSelect", "netlistConnectionModeSelect"
  ],
  services: [
    "singleViewSession", "compareViewSessions", "logProcess",
    "clamp", "layoutSpacingController", "setSingleLayoutPolicy",
    "timingDisplayController"
  ]
});
