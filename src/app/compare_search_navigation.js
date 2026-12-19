import { runFocusedViewCommand } from "../application/focused_view_command.js";
import { resolveSearchTargetAction, findSearchTargetNode, isSearchTargetInPath, netFocusIssue } from "./searchLocatePolicy.js";
import { createCompareSearchCandidate } from "./compare_search_candidate.js";
import { writeProcessLogSafely } from "./processLog.js";
import { errorMessage, readErrorField } from "../foundation/log_details.js";

export function createCompareSearchNavigation({ scope, readBridge, select, clearSelection, rebuild,
  commitFocus, updateControls, setStatus, logProcess, hideResults }) {
  let requestId = 0, pending;
  const scopeFailures = new WeakSet();
  const immutableIds = new WeakMap();
  let nextImmutableId = 1;
  const identity = value => {
    if (!value || typeof value !== "object") return value;
    if (!immutableIds.has(value)) immutableIds.set(value, nextImmutableId++);
    return immutableIds.get(value);
  };
  function navigationKey(context) {
    return JSON.stringify([context.version, context.outputName, context.syncRoots,
      context.activeSide, context.syncSelection, context.syncViewport,
      ...["left", "right"].map((side) => {
        const session = readBridge().readState(side);
        // A staged mount reframes the live camera before publishing its roots.
        // Camera/reference changes are presentation, not a superseding query.
        return [session.viewMode, session.coneDepth, session.faninDepth, session.fanoutDepth,
          session.focusedRootRefs, session.activeFocusedRootRef, session.showPath,
          session.selectedObjectRef, identity(session.overrides), identity(session.layoutPolicy), identity(session.presentationPolicy)];
      })]);
  }
  function handle(result, add = false, connection = false) {
    let context;
    try {
      context = scope.snapshot();
      if (connection) result = scope.forSide({ ...result, moduleName: context.modules[result.side] }, result.side, context);
    }
    catch (error) {
      if (!connection && result?.searchScope === undefined) return false;
      if (!scopeFailures.has(error)) {
        if (error && typeof error === "object") scopeFailures.add(error);
        writeProcessLogSafely(logProcess, "error", "navigation", "Compare search scope failed", { operation: "search.compare.navigate",
          code: "search.compare.failed", side: result.side, documentId: result.objectRef?.documentId,
          documentRevision: result.sourceRevision, moduleName: result.moduleName, retainedPreviousView: true, error });
      }
      try { setStatus("Compare search is unavailable. See Process Log."); } catch { /* Preserve the source scope failure. */ }
      return true;
    }
    if (!context.active && result?.searchScope === undefined) return false;
    const id = ++requestId;
    pending?.abort(); pending = null;
    if (!scope.accepts(result, context)) {
      setStatus("Search scope changed. Search again in the applied Compare modules.");
      return true;
    }
    const { side, target } = result;
    const bridge = readBridge();
    const graph = context.graphs[side];
    const full = context.fullGraphs[side];
    if (!graph || graph.moduleName !== result.moduleName || !full) {
      setStatus("Compare is loading. Search again when the workspace is ready."); return true;
    }
    if (!isSearchTargetInPath(target, graph)) {
      setStatus("Outside Show Path · Add as start or end to edit the query."); return true;
    }
    let committed = false, settled = false;
    const isScopeCurrent = () => id === requestId && scope.accepts(result);
    let isCurrent = isScopeCurrent;
    const label = `${side === "left" ? "A" : "B"} · ${result.moduleName}`;
    const reportFailure = (error) => {
      if (settled || id !== requestId || readErrorField(error, "name") === "AbortError") return;
      try { if (!isCurrent()) return; } catch { /* Preserve the original callback exception. */ }
      settled = true;
      const document = context.documents?.[side] || context.document;
      const occurrence = context.occurrences?.[side];
      // Once mounted, the render boundary owns any presentation failure.
      if (!committed) writeProcessLogSafely(logProcess, "error", "navigation", "Compare search failed", {
        operation: "search.compare.navigate", code: "search.compare.failed", side, requestId: id,
        documentId: document.documentId, documentRevision: document.sourceRevision,
        moduleName: result.moduleName, rootModuleName: occurrence?.rootModuleName,
        occurrencePath: occurrence?.occurrencePath, kind: target.kind, retainedPreviousView: true, error
      });
      setStatus(`Search ${label}: ${errorMessage(error)}`);
    };
    const locate = () => {
      if (!isScopeCurrent()) return;
      const current = scope.snapshot().graphs[side];
      const unrouted = target.kind === "net" && current?.unroutedNets?.includes(target.name);
      if (!unrouted && resolveSearchTargetAction(target, current) !== "locate") {
        setStatus(`Search ${label}: ${result.label} is unavailable in the current graph`); return;
      }
      select(target.kind, target.name, !unrouted, side, false);
      setStatus(unrouted ? `Search ${label}: net ${result.label} is not routed; enable Route net in Selection to restore`
        : `Search ${label}: ${result.kind} ${result.label}`);
    };
    try {
      if (add && target.kind === "net") {
        const issue = netFocusIssue(result, full);
        if (issue) { setStatus(`Search ${label}: ${issue}`); return true; }
      }
      hideResults();
      if (target.kind === "module") {
        bridge.setActiveSide(side); clearSelection(side); updateControls();
        setStatus(`Search: ${label}`); return true;
      }
      const action = add && target.kind === "net" ? "focus" : resolveSearchTargetAction(target, graph, full);
      if (!add && (action === "locate" || target.kind === "net" && graph.unroutedNets?.includes(target.name))) {
        locate(); return true;
      }
      const portInPath = target.kind === "port" && graph.path && findSearchTargetNode(target, full);
      if (action === "unavailable" && !portInPath || add && !["cell", "expression", "net"].includes(target.kind)) {
        setStatus(`Search ${label}: ${result.label} is unavailable in the current graph`); return true;
      }
      const candidate = createCompareSearchCandidate({ context, bridge, side, target });
      let expectedKey = navigationKey(context);
      const current = () => isScopeCurrent() && expectedKey === navigationKey(scope.snapshot());
      isCurrent = current;
      const controller = new AbortController(); pending = controller;
      runFocusedViewCommand({
        command: { type: "focus.add" }, dispatch: () => candidate,
        readGraph: () => scope.snapshot().graphs[side], isReady: bridge.isWorkspaceReady,
        resetViewport: () => {},
        rebuild(callbacks) {
          rebuild({ ...callbacks, focusCandidate: candidate.focusCandidate, signal: controller.signal,
            pathCurrent: current, commitPath() {
              // The workspace installer checks pathCurrent before its atomic
              // install. This callback must commit the same accepted candidate;
              // silently dropping it would publish a graph with the old query.
              candidate.commit(); commitFocus(); committed = true;
              expectedKey = navigationKey(scope.snapshot());
            }, onCommitted: callbacks.onRendered });
        },
        onRejected() {
          settled = true; if (pending === controller) pending = null;
          setStatus("Search target could not be added: Focused root limit reached");
        },
        onRendered() {
          if (!current()) return;
          if (!committed) {
            candidate.commit(); commitFocus(); committed = true;
            expectedKey = navigationKey(scope.snapshot());
          }
          locate(); settled = true; if (pending === controller) pending = null;
        },
        onCancelled() { settled = true; if (pending === controller) pending = null; },
        onFailed: reportFailure
      });
    } catch (error) { reportFailure(error); }
    return true;
  }
  // An Inspector link has already passed the applied occurrence check. Give
  // it the same atomic Focused transition and stale-result checks as Search.
  function revealConnection(target, side) {
    return handle({ target, label: target.name, kind: target.kind, side }, false, true);
  }
  return Object.freeze({ handle, revealConnection });
}
