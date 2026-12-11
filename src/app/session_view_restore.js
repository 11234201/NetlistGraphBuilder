import { writeProcessLogSafely } from "./processLog.js";
import { normalizeFocusedRootNodeIds } from "./focusedViewPolicy.js";
import { normalizeSingleViewMode } from "./singleViewMode.js";

export function restoreSessionNavigation(restore, bridge) {
  const roots = normalizeFocusedRootNodeIds(restore?.focusedRootNodeIds, restore?.coneRootNodeId);
  const query = {};
  for (const key of ["coneDepth", "faninDepth", "fanoutDepth"]) {
    if (Number.isFinite(Number(restore?.[key]))) query[key] = Number(restore[key]);
  }
  const viewMode = restore?.viewMode ? normalizeSingleViewMode(restore.viewMode) : null;
  if (!viewMode || viewMode === "focused" && !roots.length) { bridge.importQuery(query); return; }
  bridge.importNavigation({ ...query, showPath: restore.showPath || null, viewMode,
    focusedRootNodeIds: viewMode === "focused" ? roots : [], focusedRootRefs: restore.focusedRootRefs,
    activeFocusedRootNodeId: restore.activeFocusedRootNodeId });
}

export function restoreSessionCameraAndRouting(restore, { bridge, overrides, setOverrides, logProcess, documentId, documentRevision, moduleName }) {
  if (restore?.unroutedNets) setOverrides({ ...overrides,
    graphOverrides: { ...overrides.graphOverrides, unroutedNets: restore.unroutedNets } });
  if (!restore) return;
  bridge.importViewport(restore, {
    onWarning: warning => writeProcessLogSafely(logProcess, "warning", "persistence", "Saved camera frame is invalid; fitted the restored view", {
      ...warning, operation: "session.restore", documentId, documentRevision, moduleName, sessionId: "single:primary", view: "single"
    })
  });
}
