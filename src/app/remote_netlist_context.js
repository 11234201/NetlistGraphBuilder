import { buildModuleHierarchy } from "../domains/netlist/module_hierarchy.js";
import { wasProviderRequestReported } from "../platform/provider_client.js";
import { readNetlistViewSource } from "./compare_source_scope.js";

// Legacy state projection for the remote input boundary. Consumers receive
// narrow queries and a committed-session subscription rather than app state.
export function createRemoteNetlistContext(state, sessions, { search, applyTiming, attachSnapshots, refreshHierarchy, logProcess,
  readCompareSource = side => readNetlistViewSource(state, side) } = {}) {
  let source = null;
  const snapshotHierarchies = new WeakMap();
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
    try { logProcess?.("error", "navigation", "Could not update live hierarchy", {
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
  const timingFor = side => side ? state.compare.sideTiming[side] || (readCompareSource(side).pinned ? null : state.timing) : state.timing;
  const providerPort = Object.freeze({
    readSource: () => state.document,
    readView: () => view(),
    readTimingViews: () => [
      { ...view(null), dataset: state.timing },
      ...["left", "right"].filter(side => state.compare[side + "ModuleName"] && !readCompareSource(side).pinned).map(side =>
        ({ ...view(side), dataset: timingFor(side) }))
    ],
    readRefreshView: () => {
      const current = view(readCompareSource(activeSide()).pinned ? null : activeSide()), side = current.side;
      return { moduleName: current.moduleName,
        occurrenceContext: { rootModuleName: current.rootModuleName, occurrencePath: current.occurrencePath },
        transform: { ...(side ? state.compare.transforms[side] : state.transform) },
        viewportFrame: side ? state.compare.viewportFrames[side] : state.viewportFrame,
        viewMode: side ? state.compare.viewModes[side] : state.viewMode,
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
  return {
    providerPort, search,
    readHierarchy: () => {
      const current = readCompareSource(activeSide());
      return current.pinned ? snapshotHierarchy(current.modules) : matches(source) ? source.hierarchy : state.design ? buildModuleHierarchy(state.design) : null;
    },
    reportHierarchyFailure: report,
    modules: (side = activeSide()) => { const current = readCompareSource(side);
      return current.modules.map(module => ({ id: module.name, name: module.name, active: module.name === current.scope.moduleName })); },
    readNetlist: () => remoteNetlistContext(state.currentSourceLabel, state.currentModule,
      state.occurrenceContext, state.compare, state.document, readCompareSource(activeSide())),
    timing: (point, side = activeSide()) => (timingFor(side)?.records || [])
      .filter(record => record.point === point && (!record.module || record.module ===
        (side ? state.compare.graphs[side]?.moduleName : state.currentModule?.name))),
    subscribeSelections: listener => sessions.subscribe(listener)
  };
}

export function remoteNetlistContext(source, module, occurrence, compare, document, viewSource = null) {
  const current = compare.active ? viewSource : null;
  return {source:current?.pinned ? current.document.source?.name || "Live snapshot" : source,
    mode:compare.active ? "Compare" : "Single", moduleName:current?.scope.moduleName || module?.name,
    occurrence:current ? { rootModuleName: current.scope.rootModuleName, occurrencePath: current.scope.occurrencePath } : occurrence,
    pair:compare.active ? [compare.leftModuleName,compare.rightModuleName] : undefined,
    activeSide:compare.active ? ({left:"A",right:"B"})[compare.activeSide] : undefined,
    documentId:(current?.document || document)?.documentId, sourceRevision:(current?.document || document)?.sourceRevision};
}
