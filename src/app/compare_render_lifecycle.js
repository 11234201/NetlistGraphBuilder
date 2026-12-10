import { cancelSchematicRender } from "../render/progressiveSvgRenderer.js";

// Request-local cancellation owns resource release and whether an incomplete
// first drawing can be cleared. A committed pair remains visible until install.
export function createCompareRenderLifecycle({ staged, signal, request, layoutController,
  isActive, isLayoutCurrent, releaseLayout, mounts, clearWorkspace, updateStatuses, onFailed, onCancelled }) {
  let cancellationReported = false;

  function retainPrevious() {
    if (!staged || !isLayoutCurrent()) return;
    layoutController.abort();
    releaseLayout();
    if (request.isCurrent() && isActive()) updateStatuses("ready");
  }

  return {
    onFailed(error) {
      retainPrevious();
      onFailed?.(error);
    },
    onCancelled() {
      if (signal && cancellationReported) return;
      cancellationReported = true;
      if (!staged && signal?.aborted && request.isCurrent() && isActive()) {
        layoutController.abort();
        if (isLayoutCurrent()) releaseLayout();
        for (const mount of mounts) {
          cancelSchematicRender(mount);
          mount.replaceChildren();
        }
        clearWorkspace();
        updateStatuses("cancelled");
      }
      retainPrevious();
      onCancelled?.();
    }
  };
}
