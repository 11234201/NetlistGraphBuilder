// A narrow adapter for the existing workspace lifecycle, with no owned UI state.
export function createLibraryWorkspaceRefresh({ readContext, cancelJobs, renderSingle, renderCompare }) {
  return (signal, proposal) => {
    if (signal?.aborted) return Promise.reject(cancelled());
    const context = readContext();
    cancelJobs();
    const viewCandidate = proposal && {
      [context.compareActive ? "compare" : "single"]: { cellConfig: proposal.cellConfig },
      isCurrent: proposal.isCurrent, commit: proposal.commit
    };
    if (context.compareActive) return new Promise((resolve, reject) => renderCompare({
      signal, viewCandidate, onCommitted: resolve, onFailed: reject, onCancelled: () => reject(cancelled())
    }));
    if (context.hasModule) return new Promise((resolve, reject) => renderSingle(context.selectedNodeId, {
      signal, viewCandidate, onRendered: resolve, onFailed: reject, onCancelled: () => reject(cancelled())
    }));
    return Promise.resolve();
  };
}

function cancelled() { const error = new Error("Library workspace refresh cancelled"); error.name = "AbortError"; return error; }
