import { createCanvasResizeController } from "../ui/canvas_resize_controller.js";
import { createViewportFrame } from "../foundation/viewport_frame.js";
import { getViewportHost } from "../ui/viewport_host.js";
import { writeProcessLogSafely } from "./processLog.js";

export function createWorkbenchViewportBridge({
  readViews, singleViewSession, compareViewSessions, applyTransform, applyCompareTransforms,
  windowTarget, requestFrame, cancelFrame, ResizeObserverClass, MutationObserverClass, commitView, previewView,
  readCommittedViewportFrame, readContext, logProcess
}) {
  const reported = new WeakMap();
  return createCanvasResizeController({
    readViews, windowTarget, requestFrame, cancelFrame, ResizeObserverClass, MutationObserverClass, previewViewport: previewView,
    readCommittedViewportFrame(view, identity) {
      try {
        const frame = readCommittedViewportFrame?.(view.mount, identity);
        reported.delete(view.mount);
        return frame;
      }
      catch (error) {
        let context;
        try { context = readContext?.(); } catch { /* Preserve the capture failure. */ }
        const scope = {
          documentId: context?.documentId, documentRevision: context?.documentRevision,
          view: view.id === "single" ? "single" : "compare", side: view.id === "single" ? null : view.id,
          sessionId: view.id === "single" ? "single:primary" : `compare:${view.id}`
        };
        const previous = reported.get(view.mount);
        if (previous?.error !== error || Object.keys(scope).some(key => previous?.[key] !== scope[key])) {
          reported.set(view.mount, { ...scope, error });
          writeProcessLogSafely(logProcess, "error", "render", "Viewport mount capture failed", {
            operation: "viewport.resize.capture", code: "viewport.capture-failed", error,
            ...scope, outcome: "retained-viewport"
          });
        }
        throw error;
      }
    },
    commit(id, viewport) {
      if (commitView?.(id, viewport)) return;
      // Resizing preserves physical magnification, so it also preserves the
      // current LOD while a paired resize settles each canonical frame. The
      // Compare adapter applies both panes on either side's commit.
      const detailHosts = new Map();
      for (const view of readViews() || []) {
        const host = view.id === "single" ? view.mount : view.mount?.closest?.(".compare-side");
        if (host?.classList) detailHosts.set(host, host.classList.contains("is-low-detail"));
      }
      const current = (readViews() || []).find(view => view.id === id);
      const host = current && getViewportHost(current.mount);
      const bounds = host?.getContentBounds(), rect = host?.getViewportRect();
      const command = { type: "viewport.set", viewport, recordHistory: false,
        ...(bounds && rect?.width > 0 && rect?.height > 0 ? { viewportFrame: createViewportFrame(bounds, rect) } : {}) };
      try {
        if (id === "single") {
          singleViewSession.dispatch(command);
          applyTransform(false);
        } else if (id === "left" || id === "right") {
          compareViewSessions.dispatch(id, command);
          applyCompareTransforms();
        } else {
          throw new Error(`Unknown canvas viewport: ${id}`);
        }
      } finally {
        for (const [host, lowDetail] of detailHosts) host.classList.toggle("is-low-detail", lowDetail);
      }
    }
  });
}
