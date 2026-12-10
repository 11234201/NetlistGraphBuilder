// Canonical camera updates and transaction rollback share the same side routing.
// Archive-only undefined frame intent is restored through the import boundary.
export function createWorkspaceViewportCommit({ readSingleViewSession, readCompareViewSessions, sideOf }) {
  return function commitViewportData(target, viewport, viewportFrame, { restore = false } = {}) {
    const side = sideOf(target);
    const bridge = side ? readCompareViewSessions() : readSingleViewSession();
    if (restore) {
      if (side) return bridge.importState(side, { viewport, viewportFrame });
      return bridge.importState({ viewport, viewportFrame });
    }
    const command = { type: "viewport.set", viewport, viewportFrame, recordHistory: false };
    return side ? bridge.dispatch(side, command) : bridge.dispatch(command);
  };
}
