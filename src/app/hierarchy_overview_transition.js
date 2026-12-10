import { writeProcessLogSafely } from "./processLog.js";

export const HIERARCHY_OVERVIEW_MODE = "hierarchy-overview";

const readyViewport = Object.freeze({ x: 0, y: 0, scale: 1 });

export function createHierarchyOverviewTransition({ readScope, readCount, commitSide, renderSingle, renderCompare, runHistory, updateControls, logProcess }) {
  return function openOverview(target) {
    const currentScope = readScope();
    const scope = { ...currentScope, modules: { ...currentScope.modules } };
    const targets = scope.compare ? target === "left" || target === "right" ? [target] : ["left", "right"] : [null];
    if (targets.some(side => !readCount(side))) {
      const error = new Error("Hierarchy Overview requires a defined submodule in each selected view.");
      error.code = "UNSUPPORTED_FOR_MODULE";
      throw error;
    }
    const sides = targets.filter(side => {
      const key = side || "single";
      return scope.modes[key] !== HIERARCHY_OVERVIEW_MODE || scope.overlaid?.[key];
    });
    if (!sides.length) return;
    const sameScope = () => {
      const current = readScope();
      return current.documentId === scope.documentId && current.sourceRevision === scope.sourceRevision &&
        current.compare === scope.compare && targets.every(side => {
          const key = side || "single";
          return current.modules[key] === scope.modules[key] && current.occurrences?.[key] === scope.occurrences?.[key];
        });
    };
    const commit = () => { for (const side of sides) commitSide(side, readyViewport); };
    return runHistory({ label: "Hierarchy Overview", affectedSessionIds: sides.map(side => side ? `compare:${side}` : "single:primary") },
      () => new Promise((resolve, reject) => {
        let settled = false;
        const cancel = () => {
          if (settled) return;
          settled = true;
          reject(new DOMException("Hierarchy Overview superseded", "AbortError"));
        };
        const complete = (result) => {
          if (settled) return;
          if (!sameScope()) return cancel();
          updateControls();
          settled = true;
          resolve(result);
        };
        const callbacks = {
          onCancelled: cancel,
          onFailed(error) {
            if (settled) return;
            if (!sameScope()) return cancel();
            settled = true;
            writeProcessLogSafely(logProcess, "error", "render", "Hierarchy Overview could not be opened", {
              operation: "hierarchy.overview", code: error?.code || "hierarchy.overview-open-failed",
              error, documentId: scope.documentId, sourceRevision: scope.sourceRevision,
              sides: sides.filter(Boolean), modules: sides.map(side => scope.modules[side || "single"])
            }, { onlyIfUnreported: true });
            reject(error);
          }
        };
        if (scope.compare) renderCompare({ ...callbacks, onCommitted: complete,
          overviewCandidate: { sides, isCurrent: sameScope, commit } });
        else renderSingle({ ...callbacks, onRendered: complete,
          navigationCandidate: { isCurrent: sameScope, commit,
            prepareInput: input => ({ ...input, viewMode: HIERARCHY_OVERVIEW_MODE, showPath: null }) } });
      }));
  };
}
