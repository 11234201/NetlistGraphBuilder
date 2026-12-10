import { writeProcessLogSafely } from "./processLog.js";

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
