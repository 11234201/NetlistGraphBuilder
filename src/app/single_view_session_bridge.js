import { snapshotNavigationImport, resolveNavigationImport, projectNavigation, navigationGraph, importViewQuery, lostProjectedSelection } from "./view_navigation_import.js";
import { normalizeViewQuery } from "../contracts/view_query.js";
import { findGraphNodeByName, graphNodeToObjectRef, occurrenceMatches } from "../domains/netlist/graph_object_refs.js";
import { createCommandBus } from "../application/command_bus.js";
import { importViewState, initialViewState, projectViewState, normalizeNetlistLayoutCommand, importArchivedViewport } from "./view_state_import.js";
import { createViewCommandHandlers } from "../application/view_commands.js";
import { createViewSessionStore } from "../application/view_session_store.js";
import { createObjectRef, objectRefKey } from "../contracts/object_ref.js";
import { DEFAULT_FOCUSED_VIEW_POLICY } from "../foundation/view_policy.js";
import { hasProjectedValueChange } from "../foundation/structured_value.js";
import { createProviderSourceSnapshotQuery } from "./provider_source_snapshot.js";

export function createSingleViewSessionBridge({
  state,
  getDocumentId,
  sessions = createViewSessionStore(),
  maxFocusedRoots = DEFAULT_FOCUSED_VIEW_POLICY.maximumRoots,
  onDispatch = null
}) {
  const validateSelectionRef = (ref, session) => providerSelections.accepts(ref, session);
  const bus = createCommandBus(createViewCommandHandlers({ sessions, maxFocusedRoots, validateSelectionRef }), { onDispatch });

  let pendingNavigation = null;
  // Before a document opens, explicitly imported startup preferences live here.
  // Once opened, the ViewSession is authoritative; legacy fields are projections.
  let initialQuery = importViewQuery(state);
  let initialState = initialViewState(state);
  projectViewState(state, initialState);
  const context = () => ({ documentId: getDocumentId(), unitId: state.currentModule?.name,
    rootModuleName: state.occurrenceContext?.rootModuleName || state.currentModule?.name,
    occurrencePath: state.occurrenceContext?.occurrencePath });
  const currentGraph = () => navigationGraph(state.fullGraph, context().unitId, context().occurrencePath || []);
  const providerSelections = createProviderSourceSnapshotQuery({ readModules: () => state.design?.modules,
    readScope: context, readDisplayGraph: () => state.graph });
  sessions.setSelectionRefValidator("single:primary", validateSelectionRef);

  function readProjectedInspectionNode(kind, id, displayed) {
    if (!id) return null;
    const { unitId, occurrencePath = [] } = context();
    const graph = navigationGraph(displayed, unitId, occurrencePath);
    const node = findGraphNodeByName(graph, kind, id, occurrencePath);
    return node && (node.kind === "hub" || node.busAdapter) &&
      occurrenceMatches(node.ref?.occurrencePath, occurrencePath) &&
      occurrenceMatches(occurrencePath, node.ref?.occurrencePath) ? node : null;
  }

  function resolveNavigation(snapshot, graph, displayed = state.graph) {
    const scope = context();
    const navigation = resolveNavigationImport(snapshot, scope, graph, displayed);
    if (navigation.selectedObjectRef) return navigation;
    const projected = readProjectedInspectionNode("wiring", snapshot.selectedNodeId, displayed) ||
      readProjectedInspectionNode("hub", snapshot.selectedNodeId, displayed);
    return { ...navigation, selectedObjectRef: graphNodeToObjectRef(projected, scope) };
  }

  function project(session, graph = currentGraph(), displayed = state.graph) {
    initialState = Object.freeze({ viewport: session.viewport, viewportFrame: session.viewportFrame, layoutPolicy: session.layoutPolicy,
      presentationPolicy: session.presentationPolicy, overrides: session.overrides });
    state.showPath = session.showPath;
    projectViewState(state, session);
    initialQuery = normalizeViewQuery(session);
    Object.assign(state, initialQuery);
    const navigation = projectNavigation(session, graph, pendingNavigation, displayed);
    const selected = session.selectedObjectRef;
    if (selected?.kind === "cross-path") navigation.selectedNodeId = displayed?.view?.mode === "cross-hierarchy-path" &&
      displayed.nodes.some(node => node.id === selected.localId) ? selected.localId : null;
    if (!navigation.selectedNodeId && ["wiring", "hub"].includes(selected?.kind) &&
        occurrenceMatches(context().occurrencePath, selected.occurrencePath)) {
      navigation.selectedNodeId = readProjectedInspectionNode(selected.kind, selected.localId, displayed)?.id || null;
    }
    Object.assign(state, navigation);
  }

  function readQuery() {
    return normalizeViewQuery(sessions.get("single:primary") || initialQuery);
  }

  function importQuery(value = {}) {
    const query = importViewQuery(value, readQuery());
    if (!getDocumentId() || !state.currentModule?.name) {
      initialQuery = query;
      Object.assign(state, query);
      return query;
    }
    const current = synchronizeSession();
    const next = hasProjectedValueChange(current, query)
      ? sessions.update(current.sessionId, () => query) : current;
    project(next);
    return next;
  }

  function readState() {
    return sessions.get("single:primary") || initialState;
  }

  function importState(value = {}) {
    const current = readState();
    const patch = importViewState(value, current);
    if (!getDocumentId() || !state.currentModule?.name) {
      initialState = initialViewState({ ...current, ...patch });
      projectViewState(state, initialState);
      return initialState;
    }
    const session = synchronizeSession();
    const next = hasProjectedValueChange(session, patch)
      ? sessions.update(session.sessionId, () => patch, {
        invalidateComputation: Boolean(patch.layoutPolicy || patch.overrides ||
          (patch.presentationPolicy && patch.presentationPolicy.connectionMode !== session.presentationPolicy?.connectionMode))
      }) : session;
    project(next);
    return next;
  }

  function synchronizeSession() {
    const { documentId, unitId } = context();
    if (!documentId || !unitId) throw new Error("Legacy view command requires an open document and module");
    const current = sessions.get("single:primary");
    if (!current || current.documentId !== documentId || current.unitId !== unitId) {
      if (current) sessions.close(current.sessionId);
      const initial = snapshotNavigationImport(current ? {} : state);
      pendingNavigation = currentGraph() ? null : initial;
      const viewState = current ? initialViewState({ layoutPolicy: initialState.layoutPolicy,
        presentationPolicy: initialState.presentationPolicy }) : initialState;
      const session = sessions.create({ sessionId: "single:primary", documentId, domainId: "netlist", unitId,
        ...viewState, ...initialQuery, ...resolveNavigation(initial, currentGraph()) });
      project(session);
      return session;
    }
    return current;
  }

  function importNavigation(value = {}) {
    const current = synchronizeSession();
    const snapshot = snapshotNavigationImport(value);
    const graph = currentGraph();
    const patch = { ...(Object.hasOwn(value, "showPath") ? { showPath: value.showPath } : {}), ...resolveNavigation(snapshot, graph), ...importViewQuery(value, readQuery()),
      ...importViewState(value, current) };
    const next = sessions.update(current.sessionId, () => patch);
    pendingNavigation = graph ? null : snapshot;
    project(next, graph);
    return next;
  }

  function refreshNavigation(displayed = state.graph) {
    const current = synchronizeSession();
    const graph = currentGraph();
    if (!pendingNavigation || !graph) {
      const next = lostProjectedSelection(current.selectedObjectRef, state.graph, displayed)
        ? sessions.update(current.sessionId, () => ({ selectedObjectRef: null }), { invalidateComputation: false }) : current;
      project(next, graph, displayed);
      return next;
    }
    const next = sessions.update(current.sessionId,
      () => resolveNavigation(pendingNavigation, graph, displayed), { invalidateComputation: false });
    pendingNavigation = null;
    project(next, graph, displayed);
    return next;
  }

  return Object.freeze({
    setShowPath(showPath) {
      const s = synchronizeSession();
      project(sessions.update(s.sessionId, () => ({ showPath,
        ...(showPath?.enabled && s.viewMode === "search-first" ? { viewMode: "whole" } : {}) })));
    },
    sessions, importNavigation, refreshNavigation, importQuery, readQuery, readState, importState,
    importViewport(value, { onWarning } = {}) {
      const { warning, ...patch } = importArchivedViewport(value);
      if (warning) { try { onWarning?.(warning); } catch { /* Logging cannot block camera recovery. */ } }
      return importState(patch);
    },
    isWorkspaceReady: () => Boolean(state.graph && state.singleWorkspaceIdentity),
    resetNavigation() {
      initialQuery = normalizeViewQuery({ ...readQuery(), viewMode: "whole" });
      const previous = readState();
      initialState = initialViewState({ layoutPolicy: previous.layoutPolicy, presentationPolicy: previous.presentationPolicy });
      sessions.close("single:primary");
      projectViewState(state, initialState);
      pendingNavigation = null;
      state.showPath = null;
      Object.assign(state, initialQuery);
      Object.assign(state, projectNavigation({ focusedRootRefs: [] }, null));
    },
    dispatch(command) {
      const synchronized = synchronizeSession();
      const result = bus.dispatch({ ...normalizeNetlistLayoutCommand(command),
        ...(command.type === "overrides.set" ? { overrides: importViewState({ overrides: command.overrides ?? null }, synchronized).overrides } : {}),
        sessionId: "single:primary" });
      if (command.type.startsWith("focus.") || command.type === "unit.set" || command.type === "selection.reveal") {
        if (!result.rejected) pendingNavigation = null;
      } else if (pendingNavigation && command.type.startsWith("selection.")) {
        pendingNavigation = snapshotNavigationImport({ ...pendingNavigation,
          selectedNodeId: null, selectedNet: null, selectedObjectRef: result.session.selectedObjectRef });
      }
      const graph = result.session.unitId === synchronized.unitId ? currentGraph() : null;
      project(result.session, graph);
      return result;
    },
    beginComputation() {
      const current = refreshNavigation();
      return sessions.update(current.sessionId, () => ({}));
    },
    objectRefForNode(node) {
      return nodeToRef(node, getDocumentId(), state.currentModule?.name);
    },
    objectRefForNet(netName) {
      const sourceEdge = state.graph?.view?.providerTrace && state.graph.edges?.find(edge => edge.net === netName && edge.providerObjectRef);
      if (sourceEdge) return graphNodeToObjectRef(sourceEdge, context());
      return valueToRef("net", netName, getDocumentId(), state.currentModule?.name, state.occurrenceContext?.occurrencePath);
    },
    visibleObjectKeys() {
      const documentId = getDocumentId();
      const unitId = state.currentModule?.name;
      const nodeKeys = (state.graph?.nodes || []).map((node) => objectRefKey(nodeToRef(node, documentId, unitId)));
      const netKeys = [...new Set((state.graph?.edges || []).map((edge) => edge.net).filter(Boolean))]
        .map((net) => objectRefKey(valueToRef("net", net, documentId, unitId)));
      return [...nodeKeys, ...netKeys];
    }
  });
}

function valueToRef(kind, localId, documentId, unitId, occurrencePath = null) {
  if (!kind || !localId || !documentId || !unitId) return null;
  return createObjectRef({ documentId, unitId, kind, localId, occurrencePath });
}

function nodeToRef(node, documentId, unitId) {
  return graphNodeToObjectRef(node, { documentId, unitId });
}
