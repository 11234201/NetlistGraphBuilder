import { createObjectRef, objectRefKey } from "../contracts/object_ref.js";
import { findGraphNetEdges, findGraphNodeByName, findGraphSyntheticBusTrunk, graphNodeToObjectRef, objectRefToNodeId, occurrenceMatches,
  queryGraphSignalEdges,
  displayedPartialPort, isHiddenOutputRange, resolveFoldedAliasRoots } from "../domains/netlist/graph_object_refs.js";
import { immutableSnapshot } from "../foundation/immutable_snapshot.js";
import { normalizeViewQuery } from "../contracts/view_query.js";
import { normalizeViewMode } from "../foundation/view_policy.js";
import { findProviderSelectionNode } from "./provider_source_snapshot.js";

export function importViewQuery(value, current) {
  return normalizeViewQuery({ ...value,
    ...(value.viewMode !== undefined ? { viewMode: normalizeViewMode(value.viewMode) } : {})
  }, current);
}

export const SINGLE_NAVIGATION_FIELDS = Object.freeze([
  "focusedRootRefs", "focusedRootNodeIds", "activeFocusedRootNodeId", "coneRootNodeId", "selectedNodeId", "selectedNet",
  "showPath", "viewMode", "coneDepth", "faninDepth", "fanoutDepth"
]);
export const COMPARE_NAVIGATION_FIELDS = Object.freeze([
  "showPath", "focusedRootRefs", "focusedRootNodeIds", "activeFocusedRootNodeId", "selectedKind", "selectedName", "selectedSide", "selectedObjectRefs", "viewModes"
]);

// Old archives can contain graph IDs without canonical refs. Keep that explicit
// import intent until its destination graph exists; never reconstruct it from
// mutable UI projections during an ordinary command.
export function snapshotNavigationImport(value = {}) {
  return immutableSnapshot({
    focusedRootNodeIds: value.focusedRootNodeIds || (value.coneRootNodeId ? [value.coneRootNodeId] : []),
    focusedRootRefs: value.focusedRootRefs || [],
    activeFocusedRootNodeId: value.activeFocusedRootNodeId || null,
    selectedNodeId: value.selectedNodeId || null,
    selectedNet: value.selectedNet || null,
    selectedObjectRef: value.selectedObjectRef || null
  });
}

export function resolveNavigationImport(value, context, graph, displayed = graph) {
  const candidates = value.focusedRootRefs.filter((ref) =>
    ref.documentId === context.documentId && ref.unitId === context.unitId &&
    occurrenceMatches(ref.occurrencePath, context.occurrencePath));
  const refForId = (id) => {
    if (typeof id !== "string") return null;
    if (id.startsWith("net:")) {
      const name = id.slice(4);
      const node = graph?.nodes?.find((item) => (item.kind === "net" || item.kind === "hub") &&
        (item.ref?.localId || item.ref?.name || item.label) === name &&
        occurrenceMatches(item.ref?.occurrencePath, context.occurrencePath));
      return createObjectRef({ ...context, kind: "net", localId: name,
        occurrencePath: node?.ref?.occurrencePath || context.occurrencePath });
    }
    const node = graph?.nodes?.find((item) => item.id === id);
    return node ? graphNodeToObjectRef(node, context) : null;
  };
  const migrated = resolveFoldedAliasRoots(graph, value.focusedRootNodeIds, value.activeFocusedRootNodeId);
  const rootIds = migrated?.rootNodeIds ?? value.focusedRootNodeIds;
  const activeId = migrated?.activeRootNodeId ?? value.activeFocusedRootNodeId;
  const refs = rootIds.map((id, index) => {
    const candidate = candidates[index];
    if (candidate && (!graph || objectRefToNodeId(candidate, graph) === id)) return candidate;
    return refForId(id);
  }).filter(Boolean);
  const activeIndex = rootIds.indexOf(activeId);
  const active = refs.find((ref) => objectRefToNodeId(ref, graph) === activeId)
    || (!graph ? refs[activeIndex] : null) || refs[0] || null;
  const selected = value.selectedObjectRef;
  const displayedSelection = displayed?.view?.providerTrace && displayed.nodes?.find(node => node.id === value.selectedNodeId);
  const resolved = selected?.documentId === context.documentId &&
      (selected.unitId === context.unitId || findProviderSelectionNode(displayed, selected))
      ? selected : value.selectedNet
        ? refForId(`net:${value.selectedNet}`)
        : displayedSelection?.providerObjectRef || displayedSelection?.ref?.providerObjectRef
          ? graphNodeToObjectRef(displayedSelection, context) : refForId(value.selectedNodeId);
  return {
    // Both an assign and its output net could be roots in the old view.
    focusedRootRefs: migrated ? [...new Map(refs.map(ref => [objectRefKey(ref), ref])).values()] : refs,
    activeFocusedRootRef: active,
    selectedObjectRef: hiddenSelection(resolved, displayed) ? null : resolved
  };
}

export function projectNavigation(session, graph, pending = null, displayed = graph) {
  const rootIds = pending ? pending.focusedRootNodeIds
    : session.focusedRootRefs.map((ref) => objectRefToNodeId(ref, graph)).filter(Boolean);
  return {
    focusedRootRefs: Object.freeze([...session.focusedRootRefs]),
    focusedRootNodeIds: Object.freeze([...rootIds]),
    activeFocusedRootNodeId: pending ? pending.activeFocusedRootNodeId || rootIds[0] || null
      : objectRefToNodeId(session.activeFocusedRootRef, graph),
    coneRootNodeId: rootIds[0] || null,
    selectedNodeId: pending ? pending.selectedNodeId
      : session.selectedObjectRef?.kind === "net" ? null : findProviderSelectionNode(displayed, session.selectedObjectRef)?.id ||
        displayedPartialPort(displayed, session.selectedObjectRef)?.id || objectRefToNodeId(session.selectedObjectRef, graph),
    selectedNet: pending ? pending.selectedNet
      : session.selectedObjectRef?.kind === "net" ? findProviderSelectionNode(displayed, session.selectedObjectRef)?.net || session.selectedObjectRef.localId : null
  };
}

function hiddenSelection(selection, displayed) {
  return ["net", "output", "port", "implicit"].includes(selection?.kind) &&
    isHiddenOutputRange(displayed, selection.localId);
}

export function lostProjectedSelection(selection, previous, displayed) {
  if (!selection || !displayed) return false;
  if (displayed.moduleName && selection.unitId !== displayed.moduleName && !findProviderSelectionNode(displayed, selection)) return true;
  if (hiddenSelection(selection, displayed)) return true;
  if (!previous || previous === displayed) return false;
  if (findProviderSelectionNode(previous, selection)) return !findProviderSelectionNode(displayed, selection);
  if (selection.kind === "net" && previous.busProjection &&
      (!previous.moduleName || previous.moduleName === selection.unitId) &&
      !findGraphSyntheticBusTrunk(previous, selection.localId)) {
    // A logical source slice can exist only on the carrier, for example
    // when the corresponding Split slots are unused. Bits has no such
    // wire. Keep the selection if any real member survives in the new view.
    const { range, members } = queryGraphSignalEdges(previous, selection.localId);
    return Boolean(range && members.length && members.every(edge => edge.busAdapterNodeId) &&
      !displayed.unroutedNets?.includes(selection.localId) && !findGraphNetEdges(displayed, selection.localId).length);
  }
  const isProjected = (graph) => {
    if (graph.moduleName && graph.moduleName !== selection.unitId) return false;
    if (selection.kind === "net") return Boolean(findGraphSyntheticBusTrunk(graph, selection.localId));
    if (selection.kind === "hub") return Boolean(findGraphNodeByName(graph, "hub", selection.localId, selection.occurrencePath));
    return selection.kind === "wiring" &&
      Boolean(findGraphNodeByName(graph, "wiring", selection.localId, selection.occurrencePath)?.busAdapter);
  };
  return isProjected(previous) && !isProjected(displayed);
}

export function navigationGraph(graph, unitId, occurrencePath) {
  if (!graph || (graph.moduleName && graph.moduleName !== unitId)) return null;
  if (Array.isArray(occurrencePath) && graph.nodes?.some((node) => node.ref) &&
      !graph.nodes.some((node) => {
        const path = node.ref?.occurrencePath || [];
        return path.length === occurrencePath.length && path.every((part, index) => part === occurrencePath[index]);
      })) return null;
  return graph;
}
