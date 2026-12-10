import { graphNodeToObjectRef } from "../domains/netlist/graph_object_refs.js";
import { errorMessage, readErrorField } from "../foundation/log_details.js";
import { writeProcessLogSafely } from "./processLog.js";

const initialViewport = Object.freeze({ x: 0, y: 0, scale: 1 });
const operation = "hierarchy.overview.focus-glue";

export function createHierarchyOverviewFocus({ readScope, dispatch, runHistory, renderSingle, renderCompare, logProcess, setStatus }) {
  let latestRequest = 0;
  return async function focusOverviewGlue(edge, side, displayed) {
    const scope = readScope(side);
    if (!scope || scope.graph !== displayed || scope.selectedName !== edge.net) return;
    const requestId = ++latestRequest;
    const { documentId, documentRevision, fullGraph, sessionId } = scope;
    const unitId = displayed.moduleName;
    let committed = false;
    const currentScope = () => {
      const current = readScope(side);
      return requestId === latestRequest && current?.documentId === documentId && current.documentRevision === documentRevision &&
        current.unitId === unitId && current.sessionId === sessionId ? current : null;
    };
    const isCurrent = () => {
      const current = currentScope();
      return current?.graph === displayed && current?.selectedName === edge.net;
    };
    try {
      const selectedIds = edge.overviewSummary.glueCellSampleIds;
      const expected = new Set(selectedIds);
      const sources = new Map((fullGraph?.nodes || []).filter(node => node.kind === "cell" && expected.has(node.id))
        .map(node => [node.id, node]));
      const objectRefs = selectedIds.map(id => graphNodeToObjectRef(sources.get(id), { documentId, unitId }));
      if (!objectRefs.length || objectRefs.some(ref => !ref)) {
        throw Object.assign(new Error("The sampled glue cells are unavailable in this module."), { code: "OBJECT_NOT_FOUND" });
      }
      const activeObjectRef = objectRefs[0];
      const commit = () => {
        if (!isCurrent()) return;
        const result = dispatch(side, { type: "focus.replace", objectRefs, activeObjectRef });
        if (result.rejected) throw Object.assign(new Error("The sampled glue cells exceed the Focused root limit."), { code: "FOCUS_LIMIT" });
        dispatch(side, { type: "selection.set", objectRef: activeObjectRef });
        dispatch(side, { type: "viewport.set", viewport: initialViewport, viewportFrame: null });
        committed = true;
      };
      await runHistory({ label: "Focus glue logic", affectedSessionIds: [sessionId] },
        () => new Promise((resolve, reject) => {
          const callbacks = {
            onCancelled: () => reject(new DOMException("Glue focus was superseded", "AbortError")),
            onFailed: reject
          };
          if (side) {
            renderCompare({ ...callbacks, onCommitted: resolve, pathCurrent: isCurrent, commitPath: commit,
              focusCandidate: {
                sides: [side], retainPeer: true, outputName: scope.outputName,
                focusedRootNodeIds: { ...scope.focusedRootNodeIds, [side]: selectedIds },
                activeFocusedRootNodeId: { ...scope.activeFocusedRootNodeId, [side]: selectedIds[0] }
              }
            });
          } else {
            renderSingle({ ...callbacks, onRendered: resolve,
              navigationCandidate: { isCurrent, commit, prepareInput: input => ({
                ...input, viewMode: "focused", focusedRootNodeIds: selectedIds,
                activeFocusedRootNodeId: selectedIds[0], showPath: null
              }) }
            });
          }
        }));
    } catch (error) {
      if (!currentScope() || readErrorField(error, "name") === "AbortError") return;
      writeProcessLogSafely(logProcess, "error", "navigation", "Could not focus glue logic", {
        operation, code: readErrorField(error, "code") || "hierarchy.overview-glue-focus-failed", error,
        documentId, documentRevision, moduleName: unitId, requestId, sessionId, side,
        view: side ? "compare" : "single", outcome: committed ? "committed-workspace" : "kept-current-view"
      }, { onlyIfUnreported: true });
      setStatus(`Could not focus glue logic: ${errorMessage(error)}`);
    }
  };
}
