import { registerCanvasGesture } from "../ui/canvas_gesture_lifecycle.js";
import { writeProcessLogSafely } from "./processLog.js";

const DOUBLE_CLICK_INTERVAL_MS = 500;

export function createCompareTerminalCentering({
  readCanvas, readScope, select, runHistory, bindHistory, logProcess, timers = globalThis
}) {
  let pending = null;

  function cancel() {
    if (!pending) return;
    timers.clearTimeout(pending.timer);
    pending.canvas.removeEventListener("dblclick", cancel, true);
    pending.release();
    pending = null;
  }

  function selectTerminal(kind, name, side, moduleName) {
    cancel();
    runHistory({ label: "Select Compare terminal" }, () => {
      select(kind, name, false, side);
      const scope = readScope();
      const centered = bindHistory({ onRendered: () => select(kind, name, true, side, false) }).onRendered;
      const canvas = readCanvas();
      const request = { canvas, release: registerCanvasGesture(canvas, cancel), timer: null };
      canvas.addEventListener("dblclick", cancel, true);
      request.timer = timers.setTimeout(() => {
        if (pending !== request) return;
        cancel();
        try {
          const current = readScope();
          if (scope.some((value, index) => value !== current[index])) return;
          centered();
        } catch (error) {
          writeProcessLogSafely(logProcess, "error", "render", "Compare terminal could not be centered", {
            operation: "compare.selection.center", code: "compare.selection.center-failed",
            sessionId: `compare:${side}`, side, moduleName, error
          });
        }
      }, DOUBLE_CLICK_INTERVAL_MS);
      pending = request;
    });
  }

  return Object.freeze({ cancel, selectTerminal });
}

export function compareTerminalCenteringScope(compare) {
  return [
    compare.active, compare.graphs.left, compare.graphs.right, compare.selectedSide, compare.selectedKind,
    compare.selectedName, compare.transforms.left, compare.transforms.right, compare.selectionSynchronized
  ];
}
