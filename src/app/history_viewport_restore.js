import { importArchivedViewport } from "./view_state_import.js";
import { writeProcessLogSafely } from "./processLog.js";

export function createHistoryViewportRestore({ readDocumentContext, logProcess }) {
  return function restoreCameraFrames(entry, view, { archive = false } = {}) {
    const restore = (value, side = null) => {
      const { viewportFrame, ...withoutFrame } = value;
      const internalIntent = !archive && (viewportFrame === null || viewportFrame === undefined);
      const { warning, ...camera } = importArchivedViewport(internalIntent ? withoutFrame : value);
      if (warning) writeProcessLogSafely(logProcess, "warning", "navigation", "Saved camera frame is invalid; fitted the restored view", {
        ...warning, operation: "history.restore", view, side,
        sessionId: side ? `compare:${side}` : "single:primary", ...readDocumentContext(),
        moduleName: side ? entry.compare?.[`${side}ModuleName`] : entry.moduleName
      });
      return internalIntent && viewportFrame === null ? { ...camera, viewportFrame: null } : camera;
    };
    if (view === "single") {
      const camera = restore(entry);
      return { ...entry, transform: camera.viewport, viewportFrame: camera.viewportFrame };
    }
    const compare = entry.compare, transforms = {}, viewportFrames = {};
    for (const side of ["left", "right"]) {
      const camera = restore({ transform: compare.transforms?.[side],
        ...(compare.viewportFrames && Object.hasOwn(compare.viewportFrames, side)
          ? { viewportFrame: compare.viewportFrames[side] } : {}) }, side);
      transforms[side] = camera.viewport;
      viewportFrames[side] = camera.viewportFrame;
    }
    return { ...entry, compare: { ...compare, transforms, viewportFrames } };
  };
}
