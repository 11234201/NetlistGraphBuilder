import { snapshotNavigationImport, resolveNavigationImport, projectNavigation, navigationGraph, importViewQuery, lostProjectedSelection } from "./view_navigation_import.js";
import { findGraphNodeByName, graphNodeToObjectRef, objectRefToNodeId as refToNodeId } from "../domains/netlist/graph_object_refs.js";
import { createViewSessionStore } from "../application/view_session_store.js";
import { createCommandBus } from "../application/command_bus.js";
import { importViewState, initialViewState, compareSideViewState, projectCompareViewState, normalizeNetlistLayoutCommand, importArchivedViewport } from "./view_state_import.js";
import { createViewCommandHandlers } from "../application/view_commands.js";
import { createObjectRef } from "../contracts/object_ref.js";
import { hasProjectedValueChange } from "../foundation/structured_value.js";
import { scopedPresentationPolicy } from "./netlist_presentation_scope.js";
import { findExpressionNode } from "../domains/netlist/expression_objects.js";
import { createProviderSourceSnapshotQuery, findProviderSelectionNode } from "./provider_source_snapshot.js";
import { readNetlistViewSource } from "./compare_source_scope.js";

export function createCompareViewSessionBridge({
  state,
  getDocumentId,
  readCompareSource = side => readNetlistViewSource(state, side),
  sessions = createViewSessionStore(),
  onDispatch = null
}) {
  const validateSelectionRef = (ref, session) => providerSelections.accepts(ref, session, session.sessionId === "compare:left" ? "left" : "right");
  const bus = createCommandBus(createViewCommandHandlers({ sessions, validateSelectionRef }), { onDispatch });
  const sessionIdFor = (side) => `compare:${side}`;
  const contextFor = side => {
    const source = readCompareSource(side);
    return { documentId: source.document?.documentId || getDocumentId(side), sourceRevision: source.scope.sourceRevision,
      unitId: state.compare[`${side}ModuleName`], rootModuleName: source.scope.rootModuleName,
      occurrencePath: source.scope.occurrencePath };
  };

  const pendingNavigation = new Map();
  const initialStates = Object.fromEntries(["left", "right"].map((side) => [side,
    initialViewState({ ...compareSideViewState(state.compare, side), layoutPolicy: state.layoutPolicy,
      presentationPolicy: scopedPresentationPolicy(state.presentationPolicy, state.compare.presentationPolicies?.[side]) })]));
  for (const side of ["left", "right"]) projectCompareViewState(state.compare, side, initialStates[side]);
  const policies = (side, current) => {
    const source = sessions.get("single:primary") || state;
    return { layoutPolicy: source.layoutPolicy,
      presentationPolicy: scopedPresentationPolicy(source.presentationPolicy, (current || initialStates[side]).presentationPolicy) };
  };
  // Shared product policies are copied from the canonical Single session when
  // they change, never inferred from a legacy field during pointer commands.
  sessions.subscribe((next) => {
    if (next?.sessionId !== "single:primary") return;
    for (const side of ["left", "right"]) {
      const current = sessions.get(sessionIdFor(side));
      const patch = { layoutPolicy: next.layoutPolicy,
        presentationPolicy: scopedPresentationPolicy(next.presentationPolicy, current?.presentationPolicy) };
      if (!current || current.documentId !== contextFor(side).documentId || !hasProjectedValueChange(current, patch)) continue;
      project(side, sessions.update(current.sessionId, () => patch, {
        invalidateComputation: hasProjectedValueChange(current, { layoutPolicy: next.layoutPolicy })
      }));
    }
  });
  const graphFor = (side) => navigationGraph(state.compare.fullGraphs?.[side] || state.compare.graphs?.[side],
    state.compare[`${side}ModuleName`]);
  const providerSelections = createProviderSourceSnapshotQuery({ readModules: side => readCompareSource(side).modules,
    readDisplayGraph: side => state.compare.graphs?.[side], readScope: contextFor });
  for (const side of ["left", "right"]) sessions.setSelectionRefValidator(sessionIdFor(side), validateSelectionRef);
  const importedSide = (value, side) => ({
    focusedRootNodeIds: value.focusedRootNodeIds?.[side] || [],
    focusedRootRefs: value.focusedRootRefs?.[side] || [],
    activeFocusedRootNodeId: value.activeFocusedRootNodeId?.[side],
    selectedObjectRef: value.selectedObjectRefs && Object.hasOwn(value.selectedObjectRefs, side)
      ? value.selectedObjectRefs[side]
      : value.selectedSide === side && value.selectedName ? objectRefForSelection(graphFor(side),
        contextFor(side),
        value.selectedKind || "cell", value.selectedName) : null
  });

  function project(side, session, select = false) {
    if (initialStates[side].presentationPolicy !== session.presentationPolicy) initialStates[side] = Object.freeze({
      ...initialStates[side], presentationPolicy: session.presentationPolicy
    });
    ensureProjectionContainers(state.compare);
    state.compare.showPath = { ...state.compare.showPath, [side]: session.showPath || null };
    const explicitMode = session.viewMode === "hierarchy-overview" ? session.viewMode : null;
    if (state.compare.viewModes?.[side] !== explicitMode) {
      state.compare.viewModes = Object.freeze({ ...state.compare.viewModes, [side]: explicitMode });
    }
    projectCompareViewState(state.compare, side, session);
    const value = projectNavigation(session, graphFor(side), pendingNavigation.get(side), state.compare.graphs?.[side]);
    for (const key of ["focusedRootRefs", "focusedRootNodeIds", "activeFocusedRootNodeId"]) {
      state.compare[key] = Object.freeze({ ...state.compare[key], [side]: value[key] });
    }
    if (state.compare.selectedObjectRefs?.[side] !== session.selectedObjectRef) {
      state.compare.selectedObjectRefs = Object.freeze({ ...state.compare.selectedObjectRefs, [side]: session.selectedObjectRef });
    }
    if ((select || state.compare.selectedSide === side) && session.selectedObjectRef) {
      state.compare.selectedKind = session.selectedObjectRef.kind;
      const sourceObject = findProviderSelectionNode(state.compare.graphs?.[side], session.selectedObjectRef);
      state.compare.selectedName = (session.selectedObjectRef.kind === "net" ? sourceObject?.net : sourceObject?.id) || session.selectedObjectRef.localId;
      state.compare.selectedSide = side;
      if (select) state.compare.activeSide = side;
    } else if (!session.selectedObjectRef && state.compare.selectedSide === side) {
      state.compare.selectedKind = null;
      state.compare.selectedName = null;
      state.compare.selectedSide = null;
    }
  }

  function ensure(side) {
    const sessionId = sessionIdFor(side);
    const unitId = side === "left" ? state.compare.leftModuleName : state.compare.rightModuleName;
    const context = contextFor(side), documentId = context.documentId;
    const current = sessions.get(sessionId);
    if (current && current.documentId === documentId && current.unitId === unitId) return current;
    if (current) sessions.close(sessionId);
    const snapshot = snapshotNavigationImport(current ? {} : importedSide(state.compare, side));
    const graph = graphFor(side);
    if (!graph) pendingNavigation.set(side, snapshot);
    else pendingNavigation.delete(side);
    const navigation = resolveNavigationImport(snapshot, { ...context, unitId }, graph, state.compare.graphs?.[side]);
    const session = sessions.create({
      sessionId, documentId, domainId: "netlist", unitId,
      viewMode: !current && state.compare.viewModes?.[side] === "hierarchy-overview" ? "hierarchy-overview"
        : snapshot.focusedRootNodeIds.length > 0 ? "focused" : "whole",
      ...navigation,
      ...(current ? initialViewState() : initialStates[side]),
      ...policies(side, current)
    });
    project(side, session);
    return session;
  }

  function importState(side, value = {}) {
    if (!contextFor(side).documentId || !state.compare[`${side}ModuleName`]) {
      initialStates[side] = initialViewState({ ...initialStates[side], ...importViewState(value, initialStates[side]) });
      projectCompareViewState(state.compare, side, initialStates[side]);
      return initialStates[side];
    }
    const current = ensure(side);
    const patch = importViewState(value, current);
    const next = hasProjectedValueChange(current, patch)
      ? sessions.update(current.sessionId, () => patch, {
        invalidateComputation: Boolean(patch.layoutPolicy || patch.overrides ||
          (patch.presentationPolicy && patch.presentationPolicy.connectionMode !== current.presentationPolicy?.connectionMode))
      }) : current;
    project(side, next);
    return next;
  }

  function dispatch(side, command) {
    const current = ensure(side);
    const result = bus.dispatch({ ...normalizeNetlistLayoutCommand(command),
      ...(command.type === "overrides.set" ? { overrides: importViewState({ overrides: command.overrides ?? null }, current).overrides } : {}),
      sessionId: current.sessionId });
    if (command.type.startsWith("focus.") && !result.rejected) pendingNavigation.delete(side);
    if (command.type.startsWith("selection.") && pendingNavigation.has(side)) {
      pendingNavigation.set(side, snapshotNavigationImport({ ...pendingNavigation.get(side),
        selectedObjectRef: result.session.selectedObjectRef }));
    }
    project(side, result.session, command.type === "selection.set" || command.type === "selection.reveal");
    return result;
  }

  function replaceRoots(side, nodeIds, activeNodeId = null) {
    const current = ensure(side);
    const graph = state.compare.fullGraphs?.[side] || state.compare.graphs?.[side];
    const previousRefs = current.focusedRootRefs;
    const previousIds = refsToNodeIds(previousRefs, graph);
    const refs = nodeIds.map((nodeId) => {
      const previous = previousRefs[previousIds.indexOf(nodeId)];
      if (previous) return previous;
      return typeof nodeId === "string" && nodeId.startsWith("net:")
        ? createObjectRef({ documentId: current.documentId, unitId: current.unitId, kind: "net", localId: nodeId.slice(4),
          occurrencePath: contextFor(side).occurrencePath })
        : nodeToRef(graph?.nodes?.find((node) => node.id === nodeId), current);
    });
    const activeIndex = nodeIds.indexOf(activeNodeId);
    const result = bus.dispatch({
      type: "focus.replace",
      sessionId: current.sessionId,
      objectRefs: refs,
      activeObjectRef: refs[activeIndex >= 0 ? activeIndex : 0] || null
    });
    const session = result.session;
    const mirrored = {
      rootNodeIds: session.focusedRootRefs.map((ref) => refToNodeId(ref, graph)).filter(Boolean),
      activeRootNodeId: refToNodeId(session.activeFocusedRootRef, graph),
      rejected: result.rejected, effects: result.effects, session
    };
    if (!result.rejected) pendingNavigation.delete(side);
    project(side, session);
    return mirrored;
  }

  function refreshNavigation(side, displayed = state.compare.graphs?.[side], previous = state.compare.graphs?.[side]) {
    const current = ensure(side);
    const graph = graphFor(side);
    const pending = pendingNavigation.get(side);
    if (!pending || !graph) {
      const next = lostProjectedSelection(current.selectedObjectRef, previous, displayed)
        ? sessions.update(current.sessionId, () => ({ selectedObjectRef: null }), { invalidateComputation: false }) : current;
      project(side, next);
      return next;
    }
    const next = sessions.update(current.sessionId,
      () => resolveNavigationImport(pending, current, graph, displayed), { invalidateComputation: false });
    pendingNavigation.delete(side);
    project(side, next);
    return next;
  }

  return Object.freeze({
    setActiveSide(side) {
      if (side !== "left" && side !== "right") throw new Error("Unknown Compare side");
      state.compare.activeSide = side;
    },
    setShowPath(side, showPath) {
      const s = ensure(side);
      project(side, sessions.update(s.sessionId, () => ({ showPath })));
    },
    sessions, ensure, replaceRoots, dispatch, refreshNavigation, importState, readState: ensure,
    importViewport(side, value, { onWarning } = {}) {
      const { warning, ...patch } = importArchivedViewport(value);
      if (warning) { try { onWarning?.(warning); } catch { /* Logging cannot block camera recovery. */ } }
      return importState(side, patch);
    },
    isWorkspaceReady: () => Boolean(!state.compare.layoutAbortController && state.compare.workspaceIdentity && state.compare.graphs?.left && state.compare.graphs?.right),
    resetState() {
      pendingNavigation.clear();
      for (const side of ["left", "right"]) {
        const previous = sessions.get(sessionIdFor(side)) || initialStates[side];
        sessions.close(sessionIdFor(side));
        initialStates[side] = initialViewState({ presentationPolicy: previous.presentationPolicy });
        project(side, { ...initialStates[side], focusedRootRefs: [], activeFocusedRootRef: null, selectedObjectRef: null });
      }
    },
    importQuery(query, workspaceInputs = null) {
      for (const side of ["left", "right"]) {
        const current = ensure(side);
        const nextQuery = importViewQuery({ coneDepth: query.coneDepth,
          faninDepth: query.faninDepth, fanoutDepth: query.fanoutDepth,
          ...(workspaceInputs ? { viewMode: "whole", ...workspaceInputs[side] } : {})
        }, current);
        if (hasProjectedValueChange(current, nextQuery)) project(side, sessions.update(current.sessionId, () => nextQuery));
      }
    },
    importNavigation(value = {}) {
      const selectedSide = value.selectedSide;
      for (const side of ["left", "right"]) {
        const current = ensure(side);
        const snapshot = snapshotNavigationImport(importedSide(value, side));
        const graph = graphFor(side);
        const next = sessions.update(current.sessionId, () => ({
          showPath: value.showPath?.[side] || null,
          ...resolveNavigationImport(snapshot, current, graph, state.compare.graphs?.[side]),
          viewMode: value.viewModes?.[side] === "hierarchy-overview" ? "hierarchy-overview"
            : snapshot.focusedRootNodeIds.length ? "focused" : "whole",
          ...importViewState(compareSideViewState(value, side), current)
        }));
        if (graph) pendingNavigation.delete(side); else pendingNavigation.set(side, snapshot);
        project(side, next, selectedSide === side);
      }
      if (!state.compare.selectedObjectRefs?.[selectedSide]) {
        state.compare.selectedKind = state.compare.selectedName = state.compare.selectedSide = null;
      }
      if (Object.hasOwn(value, "activeSide")) {
        state.compare.activeSide = ["left", "right"].includes(value.activeSide) ? value.activeSide : null;
      }
    },
    beginComputation(side) {
      const current = refreshNavigation(side);
      return sessions.update(current.sessionId, () => ({}));
    },
    objectRef(side, kind, localId) {
      const session = ensure(side);
      const displayed = state.compare.graphs?.[side];
      const sourceEdge = kind === "net" && displayed?.view?.providerTrace && displayed.edges?.find(edge => edge.net === localId && edge.providerObjectRef);
      if (sourceEdge) return graphNodeToObjectRef(sourceEdge, session);
      const graph = kind === "hub" || displayed?.view?.providerTrace && findGraphNode(displayed, kind, localId)
        ? displayed : state.compare.fullGraphs?.[side] || displayed;
      if (kind === "net") {
        const netNode = findGraphNetNode(graph, localId);
        return createObjectRef({
          documentId: session.documentId,
          unitId: session.unitId,
          kind,
          localId,
          occurrencePath: netNode?.ref?.occurrencePath
        });
      }
      const node = findGraphNode(graph, kind, localId);
      if (node) return nodeToRef(node, session);
      return createObjectRef({ documentId: session.documentId, unitId: session.unitId, kind, localId });
    }
  });
}

function objectRefForSelection(graph, session, kind, localId) {
  if (kind === "net") {
    const netNode = findGraphNetNode(graph, localId);
    return createObjectRef({
      documentId: session.documentId,
      unitId: session.unitId,
      kind,
      localId,
      occurrencePath: netNode?.ref?.occurrencePath
    });
  }
  const node = findGraphNode(graph, kind, localId);
  if (node) return nodeToRef(node, session);
  return createObjectRef({ documentId: session.documentId, unitId: session.unitId, kind, localId });
}

function findGraphNode(graph, kind, localId) {
  if (kind === "expression") return findExpressionNode(graph, localId);
  // Selection dispatch carries a canonical name, even if it looks like a
  // different node's ID. Keep declaration-wide "port" references intact.
  if (["cell", "input", "output"].includes(kind)) return findGraphNodeByName(graph, kind, localId);
  return graph?.nodes?.find((node) => {
    if (kind === "net" || node.kind !== kind) return false;
    return node.id === localId ||
      node.ref?.instance === localId ||
      node.ref?.name === localId ||
      node.ref?.localId === localId;
  }) || null;
}

function findGraphNetNode(graph, localId) {
  return graph?.nodes?.find((node) =>
    (node.kind === "hub" || node.kind === "net") &&
    (node.ref?.localId || node.ref?.name || node.label) === localId
  ) || null;
}

function ensureProjectionContainers(compare) {
  compare.transforms ||= { left: { x: 0, y: 0, scale: 1 }, right: { x: 0, y: 0, scale: 1 } };
  compare.viewportFrames ||= { left: null, right: null };
  compare.nodePositions ||= { left: new Map(), right: new Map() };
  compare.nodeSizes ||= { left: new Map(), right: new Map() };
  compare.graphOverrides ||= {
    left: { nodeProperties: {}, cellPinDirections: {} },
    right: { nodeProperties: {}, cellPinDirections: {} }
  };
  compare.focusedRootNodeIds ||= { left: [], right: [] };
  compare.focusedRootRefs ||= { left: [], right: [] };
  compare.activeFocusedRootNodeId ||= { left: null, right: null };
}

function refsToNodeIds(refs, graph) {
  return (Array.isArray(refs) ? refs : []).map((ref) => refToNodeId(ref, graph)).filter(Boolean);
}

function nodeToRef(node, session) {
  return graphNodeToObjectRef(node, { documentId: session.documentId, unitId: session.unitId });
}
