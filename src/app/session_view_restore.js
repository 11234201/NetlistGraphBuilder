import { writeProcessLogSafely } from "./processLog.js";
import { normalizeFocusedRootNodeIds } from "./focusedViewPolicy.js";
import { normalizeSingleViewMode } from "./singleViewMode.js";
import { createObjectRef } from "../contracts/object_ref.js";
import { findGraphNodeByName, graphTerminalPorts, queryGraphSignalEdges, sameOccurrencePath } from "../domains/netlist/graph_object_refs.js";
import { matchesArchivedOccurrence } from "./archived_occurrence.js";

export function restoreSessionNavigation(restore, bridge) {
  const roots = normalizeFocusedRootNodeIds(restore?.focusedRootNodeIds, restore?.coneRootNodeId);
  const query = {};
  for (const key of ["coneDepth", "faninDepth", "fanoutDepth"]) {
    if (Number.isFinite(Number(restore?.[key]))) query[key] = Number(restore[key]);
  }
  const viewMode = restore?.viewMode ? normalizeSingleViewMode(restore.viewMode) : null;
  if (!viewMode || viewMode === "focused" && !roots.length) { bridge.importQuery(query); return; }
  bridge.importNavigation({ ...query, showPath: restore.showPath || null, viewMode,
    focusedRootNodeIds: viewMode === "focused" ? roots : [], focusedRootRefs: restore.focusedRootRefs,
    activeFocusedRootNodeId: restore.activeFocusedRootNodeId });
}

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

function validOccurrence(document, occurrence, ref) {
  const path = occurrence?.occurrencePath || [];
  return sameOccurrencePath(path, ref.occurrencePath || []) &&
    (!path.length || matchesArchivedOccurrence(document.model, occurrence, ref.unitId));
}

// Resolve against the installed display, preserving the logical bit or pin.
// No search, camera change or extra view-history entry is part of recovery.
export function restoreSessionSelection(saved, { graph, document, sourceIdentity, occurrence, setSelectedNode, setSelectedNet, logProcess }) {
  if (!saved?.selectedObjectRef) return;
  const warn = (reason, error) => writeProcessLogSafely(logProcess, "warning", "persistence", "Saved selection could not be restored", {
    operation: "session.restore", code: "session.selection-unavailable", reason, ...(error !== undefined && { error }),
    documentId: document?.documentId, documentRevision: document?.sourceRevision, moduleName: graph?.moduleName,
    view: "single", sessionId: "single:primary", recovery: "retained-restored-view"
  });
  try {
    const ref = createObjectRef(saved.selectedObjectRef);
    if (!document || !graph || saved.selectionSourceUnverified || !sourceIdentity?.fingerprint ||
        saved.sourceIdentity?.fingerprint !== sourceIdentity.fingerprint ||
        saved.documentId !== document.documentId || ref.documentId !== document.documentId ||
        saved.unitId !== graph.moduleName || saved.moduleName !== graph.moduleName || ref.unitId !== graph.moduleName ||
        !validOccurrence(document, occurrence, ref)) {
      return warn("scope-changed");
    }
    if (ref.kind === "net") {
      const { edges, range } = queryGraphSignalEdges(graph, ref.localId);
      // Edge highlighting only requires overlap. A saved slice must fit the
      // whole declaration, using the resolved signal ID even for escaped names.
      const declarations = graph.signalConnections?.signalRanges;
      const declared = range && Object.hasOwn(declarations || {}, range.signalId) && declarations[range.signalId];
      if (declared && (Math.min(range.left, range.right) < Math.min(declared.msb, declared.lsb) ||
          Math.max(range.left, range.right) > Math.max(declared.msb, declared.lsb))) return warn("net-range-outside-declaration");
      if (ref.terminalId || (!edges.length && !graph.unroutedNets?.includes(ref.localId))) return warn("net-unavailable");
      setSelectedNet(ref.localId, false);
      return;
    }
    const node = findGraphNodeByName(graph, ref.kind, ref.localId, ref.occurrencePath);
    if (!node || (node.kind === "cell" && node.ref?.instance !== ref.localId)) return warn("node-unavailable");
    if (["input", "output"].includes(node.kind) && node.ref?.name !== ref.localId &&
        node.ref?.parentName !== ref.localId && !node.logicalPorts?.some(port => port.name === ref.localId)) {
      return warn("node-unavailable");
    }
    if (ref.terminalId && !graphTerminalPorts(node, ref.terminalId).length &&
        !(["input", "output"].includes(node.kind) && (node.ref?.name === ref.terminalId ||
          node.logicalPorts?.some(port => port.name === ref.terminalId)))) return warn("terminal-unavailable");
    setSelectedNode(node.id, false, { objectRef: ref });
  } catch (error) { warn("invalid-selection", error); }
}
