import { createViewHistoryEntry } from "./viewHistory.js";
import { normalizeCompareSyncSettings } from "./compare_sync_settings.js";
import { normalizeFocusedRootNodeIds as normalizePolicyRoots } from "./focusedViewPolicy.js";
export { SESSION_STATE_KEY, LEGACY_SESSION_STATE_KEY, loadSessionState, saveSessionState } from "../persistence/session_storage.js";
import { createSourceIdentity } from "../persistence/source_identity.js";
import { isObjectRef } from "../contracts/object_ref.js";
import { DEFAULT_LAYOUT_PROVIDER_ID, isLayoutProviderId } from "../layout/providerDefaults.js";
import { cloneNetRoutingOverrides } from "../domains/netlist/net_routing.js";
import { NETLIST_BUS_PROJECTION_VERSION } from "../domains/netlist/netlist_bus_projection.js";
import { comparePresentationPolicies } from "./netlist_presentation_scope.js";

export function getSessionLayoutProviderId(session) {
  const providerId = session?.layoutProviderId;
  return isLayoutProviderId(providerId) ? providerId : DEFAULT_LAYOUT_PROVIDER_ID;
}

export function getSessionLayoutProviderMigration(session) {
  if (!session || !Object.hasOwn(session, "layoutProviderId") || isLayoutProviderId(session.layoutProviderId)) return null;
  return {
    fromProvider: session.layoutProviderId,
    toProvider: DEFAULT_LAYOUT_PROVIDER_ID,
    reason: session.layoutProviderId === "simple-layered" ? "retired" : "unsupported"
  };
}

export function comparePathSnapshot(state) {
  if (!state.compare?.active || !(state.compare.showPath?.left || state.compare.showPath?.right)) return null;
  return createViewHistoryEntry(state, { kind: "compare" });
}

export function createSessionSnapshot(state, compareEntry = comparePathSnapshot(state)) {
  const focusedRootNodeIds = normalizeFocusedRootNodeIds(
    state.focusedRootNodeIds,
    state.coneRootNodeId
  );
  return {
    domainId: state.document?.domainId || "netlist",
    documentId: state.document?.documentId || null,
    unitId: state.currentModule?.name || null,
    sourceIdentity: state.sourceIdentity || createSourceIdentity(
      state.currentSourceLabel || state.document?.source?.name,
      state.currentSource
    ),
    source: state.currentSource,
    sourceLabel: state.currentSourceLabel,
    ...(state.sourceFiles?.length > 1 ? { sourceFiles: state.sourceFiles.map(({ name, text }) => ({ name, text })) } : {}),
    moduleName: state.currentModule?.name || null,
    compareSync: normalizeCompareSyncSettings(state.compare),
    ...(compareEntry ? { comparePathView: compareEntry } : {}),
    showPath: state.showPath, occurrenceContext: state.occurrenceContext,
    viewMode: state.viewMode,
    coneRootNodeId: state.coneRootNodeId,
    focusedRootNodeIds,
    focusedRootRefs: normalizeFocusedRootRefs(state.focusedRootRefs),
    activeFocusedRootNodeId: focusedRootNodeIds.includes(state.activeFocusedRootNodeId)
      ? state.activeFocusedRootNodeId
      : focusedRootNodeIds[0] || null,
    coneDepth: state.coneDepth,
    faninDepth: state.faninDepth,
    fanoutDepth: state.fanoutDepth,
    searchQuery: state.searchQuery,
    showAliases: state.showAliases,
    ...cloneNetRoutingOverrides(state.graphOverrides),
    layoutProviderId: getSessionLayoutProviderId({ layoutProviderId: state.layoutFallbackFromProviderId || state.layoutProviderId }),
    layoutProviderPreferenceVersion: 2,
    transform: { ...state.transform },
    useFanoutHubs: state.useFanoutHubs,
    layoutPolicy: {
      name: state.layoutPolicy?.name,
      spacing: { ...(state.layoutPolicy?.spacing || {}) },
      features: { ...(state.layoutPolicy?.features || {}) }
    },
    presentationPolicy: { ...(state.presentationPolicy || {}) },
    comparePresentationPolicies: comparePresentationPolicies(state),
    connectionProjectionVersion: NETLIST_BUS_PROJECTION_VERSION,
    timingDisplayPolicy: {
      metrics: [...(state.timingDisplayPolicy?.metrics || ["slack"])],
      threshold: Number.isFinite(Number(state.timingDisplayPolicy?.threshold))
        ? Number(state.timingDisplayPolicy.threshold)
        : 0.0
    }
  };
}

function normalizeFocusedRootNodeIds(value, legacyRootNodeId = null) {
  return normalizePolicyRoots(value, legacyRootNodeId);
}

function normalizeFocusedRootRefs(value) {
  return (Array.isArray(value) ? value : [])
    .filter((ref) => isObjectRef(ref))
    .map((ref) => ({
      ...ref,
      ...(Array.isArray(ref.occurrencePath) ? { occurrencePath: [...ref.occurrencePath] } : {})
    }));
}
