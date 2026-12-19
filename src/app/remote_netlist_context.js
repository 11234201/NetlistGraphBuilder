import { buildModuleHierarchy } from "../domains/netlist/module_hierarchy.js";
import { wasProviderRequestReported } from "../platform/provider_client.js";
import { readNetlistViewSource, timingForView } from "./compare_source_scope.js";
import { createProviderSourceLookup, providerFocusedObjectRef } from "../domains/netlist/provider_focused_roots.js";
import { providerProjectionForGraph } from "../domains/netlist/provider_source_registry.js";
import { findProviderSelectionNode } from "./provider_source_snapshot.js";

// Legacy state projection for the remote input boundary. Consumers receive
// narrow queries and a committed-session subscription rather than app state.
export function createRemoteNetlistContext(state, sessions, { search, applyTiming, attachSnapshots, refreshHierarchy, logProcess,
  readCompareSource = side => readNetlistViewSource(state, side) } = {}) {
  let source = null;
  const snapshotHierarchies = new WeakMap();
  const selectionLookups = new WeakMap();
  function snapshotHierarchy(modules) {
    if (!snapshotHierarchies.has(modules)) snapshotHierarchies.set(modules, buildModuleHierarchy({ modules }));
    return snapshotHierarchies.get(modules);
  }
  const matches = value => Boolean(value && state.document?.documentId === value.documentId &&
    state.document?.sourceRevision === value.sourceRevision);
  function report(error, details = {}) {
    if (error?.name === "AbortError" || error?.code === "CANCELLED" || wasProviderRequestReported(error)) return;
    let scope = { documentId: state.document?.documentId, sourceRevision: state.document?.sourceRevision };
    try { scope = view(); } catch { /* Preserve the original hierarchy failure even if its context query fails. */ }
    const message = details.operation === "navigation.hierarchy" ? "Could not open hierarchy occurrence" : "Could not update live hierarchy";
    try { logProcess?.("error", "navigation", message, {
      operation: "provider.hierarchy.ui", code: "provider.hierarchy-ui-failed", ...scope, documentRevision: scope.sourceRevision, ...details, error }, { onlyIfUnreported: true }); }
    catch { /* Diagnostics cannot interrupt navigation. */ }
  }
  function refresh() { try { refreshHierarchy?.(); } catch (error) { report(error); } }
  function disposeSource(value) {
    try { value?.dispose(); } catch (error) { report(error, { documentId: value.documentId, documentRevision: value.sourceRevision,
      operation: "provider.source.dispose", code: "provider.source-dispose-failed" }); }
  }
  function view(side = state.compare.active ? state.compare.activeSide || "left" : null) {
    const source = readCompareSource(side), scope = source.scope;
    return { documentId: source.document?.documentId, sourceRevision: source.document?.sourceRevision,
      moduleName: scope.moduleName, rootModuleName: scope.rootModuleName,
      occurrencePath: [...scope.occurrencePath], side, sessionId: side ? `compare:${side}` : "single:primary" };
  }
  const activeSide = () => state.compare.active ? state.compare.activeSide || "left" : null;
  const timingFor = side => timingForView(readCompareSource(side), side ? state.compare.sideTiming[side] : state.timing, state.timing);
  const providerPort = Object.freeze({
    readSource: () => state.document,
    readProviderModule: () => state.currentModule,
    readProviderProjection: () => providerProjectionForGraph(state.fullGraph),
    readView: () => view(),
    readSelectionSource(session) {
      const side = session.sessionId === "compare:left" ? "left" : session.sessionId === "compare:right" ? "right" : null;
      const source = readCompareSource(side), ref = session.selectedObjectRef;
      if (!ref || !source.scope.designId || source.document?.documentId !== session.documentId || source.scope.moduleName !== session.unitId) return null;
      const graph = side ? state.compare.fullGraphs[side] : state.fullGraph;
      const projection = providerProjectionForGraph(graph);
      if (projection && projection.providerBinding.designId === source.scope.designId &&
          projection.providerBinding.sourceRevision === source.scope.sourceRevision) {
        const displayed = side ? state.compare.graphs[side] : state.graph;
        const node = findProviderSelectionNode(displayed, ref);
        const origin = node?.providerObjectRef || node?.ref?.providerObjectRef;
        if (origin && !ref.terminalId) return origin;
        if (origin && node.ref?.pins?.some(pin => pin.pin === ref.terminalId))
          return { ...origin, kind: "pin", terminalId: ref.terminalId };
      }
      const module = projection || source.modules.find(module => module.name === source.scope.moduleName);
      if (!selectionLookups.has(source.modules)) selectionLookups.set(source.modules, createProviderSourceLookup(source.modules));
      try { return providerFocusedObjectRef(module, graph, ref, { ...source.scope, crossHierarchy: true,
        moduleLibrary: source.modules, sourceLookup: projection ? undefined : selectionLookups.get(source.modules) }); }
      catch (error) { if (error?.code === "provider.invalid-endpoint") return null; throw error; }
    },
    readTimingViews: () => [
      { ...view(null), dataset: state.timing },
      ...["left", "right"].filter(side => state.compare[side + "ModuleName"] && !readCompareSource(side).pinned).map(side =>
        ({ ...view(side), dataset: state.compare.sideTiming[side] || (state.timing?.providerBinding ? null : state.timing) }))
    ],
    readRefreshView: () => {
      const current = view(readCompareSource(activeSide()).pinned ? null : activeSide()), side = current.side;
      return { moduleName: current.moduleName,
        occurrenceContext: { rootModuleName: current.rootModuleName, occurrencePath: current.occurrencePath },
        transform: { ...(side ? state.compare.transforms[side] : state.transform) },
        viewportFrame: side ? state.compare.viewportFrames[side] : state.viewportFrame,
        viewMode: side ? state.compare.viewModes[side] : state.viewMode,
        ...(state.document?.model?.lazy && { providerPath: side ? state.compare.showPath?.[side] : state.showPath,
          designId: state.document.model.provider.designId }),
        focusedRootNodeIds: [...((side ? state.compare.focusedRootNodeIds[side] : state.focusedRootNodeIds) || [])],
        faninDepth: state.faninDepth, fanoutDepth: state.fanoutDepth, coneDepth: state.coneDepth };
    },
    applyTiming: (...args) => applyTiming(...args),
    attachSnapshots: (...args) => {
      if (typeof attachSnapshots !== "function") throw new TypeError("Snapshot comparison attachment is unavailable");
      return attachSnapshots(...args);
    },
    subscribeView: listener => sessions.subscribe(listener),
    installSource(value) {
      const previous = source; source = value;
      if (previous !== value) disposeSource(previous);
      refresh();
      return () => { if (source === value) { source = null; refresh(); } };
    }
  });
  sessions.subscribe(() => queueMicrotask(() => {
    if (source && !matches(source)) { const previous = source; source = null; disposeSource(previous); refresh(); }
  }));
  function readHierarchy() {
    const current = readCompareSource(activeSide());
    if (current.pinned) return snapshotHierarchy(current.modules);
    if (matches(source)) return source.hierarchy;
    if (!state.design) return null;
    return state.design.modules && Object.isFrozen(state.design.modules)
      ? snapshotHierarchy(state.design.modules) : buildModuleHierarchy(state.design);
  }
  return {
    providerPort, search, readHierarchy, reportHierarchyFailure: report,
    hierarchyControls: { readHierarchy, reportHierarchyFailure: report,
      readHierarchyRevision: () => JSON.stringify([state.document?.documentId, state.document?.sourceRevision]),
      readCurrentModule: () => state.currentModule?.name, readOccurrence: () => state.occurrenceContext },
    modules: (side = activeSide()) => { const current = readCompareSource(side);
      return current.modules.map(module => ({ id: module.name, name: module.name, active: module.name === current.scope.moduleName })); },
    readNetlist: (side = activeSide()) => remoteNetlistContext(state.currentSourceLabel, state.currentModule,
      state.occurrenceContext, state.compare, state.document, readCompareSource(side), side),
    timing: (point, side = activeSide()) => (timingFor(side)?.records || [])
      .filter(record => record.point === point && (!record.module || record.module ===
        (side ? state.compare.graphs[side]?.moduleName : state.currentModule?.name))),
    subscribeSelections: listener => sessions.subscribe(listener)
  };
}

export function remoteNetlistContext(source, module, occurrence, compare, document, viewSource = null, side = null) {
  const current = compare.active ? viewSource : null;
  const providerDocument = current?.document || document;
  const scope = viewSource?.scope, provider = providerDocument?.model?.provider;
  const providerScope = provider && scope?.designId === provider.designId && scope.sourceRevision === providerDocument.sourceRevision
    ? { designId: provider.designId, sourceRevision: providerDocument.sourceRevision,
      moduleName: scope.moduleName, rootModuleName: scope.rootModuleName, occurrencePath: [...scope.occurrencePath] } : null;
  return {source:current?.pinned ? current.document.source?.name || "Live snapshot" : source,
    mode:compare.active ? "Compare" : "Single", moduleName:current?.scope.moduleName || module?.name,
    occurrence:current ? { rootModuleName: current.scope.rootModuleName, occurrencePath: current.scope.occurrencePath } : occurrence,
    pair:compare.active ? [compare.leftModuleName,compare.rightModuleName] : undefined,
    activeSide:compare.active ? ({left:"A",right:"B"})[side || compare.activeSide] : undefined,
    documentId:providerDocument?.documentId, sourceRevision:providerDocument?.sourceRevision, providerScope};
}
