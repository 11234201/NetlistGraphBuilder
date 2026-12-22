import { createViewHistoryEntry } from "./viewHistory.js";
import { normalizeCompareSyncSettings } from "./compare_sync_settings.js";
import { normalizeFocusedRootNodeIds as normalizePolicyRoots } from "./focusedViewPolicy.js";
export { SESSION_STATE_KEY, LEGACY_SESSION_STATE_KEY, loadSessionState, saveSessionState } from "../persistence/session_storage.js";
import { createDesignSourceIdentity, createSourceIdentity, designSourceRef } from "../persistence/source_identity.js";
import { createObjectRef, isObjectRef } from "../contracts/object_ref.js";
import { DEFAULT_LAYOUT_PROVIDER_ID, isLayoutProviderId } from "../layout/providerDefaults.js";
import { normalizeLayoutPolicy } from "../layout/layoutPolicy.js";
import { cloneNetRoutingOverrides } from "../domains/netlist/net_routing.js";
import { NETLIST_BUS_PROJECTION_VERSION } from "../domains/netlist/netlist_bus_projection.js";
import { comparePresentationPolicies } from "./netlist_presentation_scope.js";
import { normalizeViewportFrame } from "../foundation/viewport_frame.js";
import { normalizeTimingDisplayPolicy } from "../timing/timing_badges.js";
import { isBuiltInSample } from "./design_source_identity.js";

export function getSessionTimingDisplayPolicy(session) {
  const stored = session?.timingDisplayPolicy;
  const policy = normalizeTimingDisplayPolicy(stored);
  if (Number.isFinite(stored?.pendingThreshold)) {
    return { ...policy, threshold: 0, pendingThreshold: stored.pendingThreshold };
  }
  if (policy.threshold === 0) return policy;
  // Older saves used the displayed dataset unit. Never guess from a newly
  // loaded report or from a provider's pre-normalization binding.
  const sideTiming = session?.compare?.sideTiming;
  const units = new Set([stored?.unit, session?.timingUnit, session?.timing?.unit,
    sideTiming?.left?.unit, sideTiming?.right?.unit].filter(Boolean));
  const unit = stored?.thresholdUnit ?? (units.size === 1 ? [...units][0] : null);
  if (unit === "ns") return policy;
  if (unit === "ps") return { ...policy, threshold: policy.threshold / 1000 };
  return { ...policy, threshold: 0, pendingThreshold: policy.threshold };
}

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
  return archiveComparePathCameraFrames(createViewHistoryEntry(state, { kind: "compare" }));
}

export function sessionTimingDisabled(state) {
  // File reports stay in memory. After replacement, including a side-specific
  // override, never repopulate the sample with synthetic measurements on reload.
  return state.sourceFiles?.length === 1 && isBuiltInSample(state.sourceFiles[0]) &&
    Boolean(!state.timing?.builtInSample || state.compare?.sideTiming?.left || state.compare?.sideTiming?.right);
}

export function createSessionSnapshot(state, compareEntry = comparePathSnapshot(state), selectedObjectRef = null,
  { timingDisabled = sessionTimingDisabled(state), comparePair } = {}) {
  const focusedRootNodeIds = normalizeFocusedRootNodeIds(
    state.focusedRootNodeIds,
    state.coneRootNodeId
  );
  const files = state.sourceFiles?.length > 1 || state.sourceFiles?.[0]?.serverRef
    ? state.sourceFiles.map(designSourceRef) : null;
  const label = state.currentSourceLabel || state.document?.source?.name;
  return {
    domainId: state.document?.domainId || "netlist",
    documentId: state.document?.documentId || null,
    unitId: state.currentModule?.name || null,
    sourceIdentity: state.sourceIdentity || (files ? createDesignSourceIdentity(label, files) : createSourceIdentity(label, state.currentSource)),
    source: files ? null : state.currentSource,
    sourceLabel: state.currentSourceLabel,
    ...(files && { sourceFiles: files }),
    moduleName: state.currentModule?.name || null,
    ...(selectedObjectRef && { selectedObjectRef: createObjectRef(selectedObjectRef) }),
    compareSync: normalizeCompareSyncSettings(state.compare),
    ...(compareEntry ? { comparePathView: archiveComparePathCameraFrames(compareEntry) } : {}),
    ...(!compareEntry && comparePair && { comparePair }),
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
    ...archiveCamera(state.transform, state.viewportFrame),
    useFanoutHubs: state.useFanoutHubs,
    layoutPolicy: normalizeLayoutPolicy(state.layoutPolicy),
    presentationPolicy: { ...(state.presentationPolicy || {}) },
    comparePresentationPolicies: comparePresentationPolicies(state),
    connectionProjectionVersion: NETLIST_BUS_PROJECTION_VERSION,
    ...(timingDisabled && { timingDisabled: true }),
    timingDisplayPolicy: {
      metrics: [...(state.timingDisplayPolicy?.metrics || ["slack"])],
      thresholdUnit: "ns",
      ...(Number.isFinite(state.timingDisplayPolicy?.pendingThreshold)
        ? { pendingThreshold: state.timingDisplayPolicy.pendingThreshold } : {}),
      threshold: Number.isFinite(Number(state.timingDisplayPolicy?.threshold))
        ? Number(state.timingDisplayPolicy.threshold)
        : 0.0
    }
  };
}

function normalizeFocusedRootNodeIds(value, legacyRootNodeId = null) {
  return normalizePolicyRoots(value, legacyRootNodeId);
}

// null is a pending Fit intent in memory. Until mounting establishes a frame,
// omit its transform too so a reload does not reinterpret it as a legacy camera.
function archiveCamera(transform, viewportFrame) {
  if (viewportFrame === null || transform === undefined) return {};
  return { transform: { ...transform },
    ...(viewportFrame !== undefined ? { viewportFrame: normalizeViewportFrame(viewportFrame) } : {}) };
}

function archiveComparePathCameraFrames(entry) {
  const { transform, viewportFrame, compare, ...snapshot } = entry;
  const { transforms, viewportFrames, ...compareSnapshot } = compare || {};
  const cameras = Object.fromEntries(["left", "right"].map(side =>
    [side, archiveCamera(transforms?.[side], viewportFrames?.[side])]));
  const savedTransforms = Object.fromEntries(Object.entries(cameras).filter(([, camera]) => camera.transform)
    .map(([side, camera]) => [side, camera.transform]));
  const savedFrames = Object.fromEntries(Object.entries(cameras).filter(([, camera]) => camera.viewportFrame)
    .map(([side, camera]) => [side, camera.viewportFrame]));
  return { ...snapshot, ...archiveCamera(transform, viewportFrame), compare: compare ? { ...compareSnapshot,
    ...(Object.keys(savedTransforms).length ? { transforms: savedTransforms } : {}),
    ...(Object.keys(savedFrames).length ? { viewportFrames: savedFrames } : {}) } : null };
}

function normalizeFocusedRootRefs(value) {
  return (Array.isArray(value) ? value : [])
    .filter((ref) => isObjectRef(ref))
    .map((ref) => ({
      ...ref,
      ...(Array.isArray(ref.occurrencePath) ? { occurrencePath: [...ref.occurrencePath] } : {})
    }));
}
