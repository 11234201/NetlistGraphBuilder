import { buildModuleHierarchy } from "../domains/netlist/module_hierarchy.js";
import { wasProviderRequestReported } from "../platform/provider_client.js";

// Legacy state projection for the remote input boundary. Consumers receive
// narrow queries and a committed-session subscription rather than app state.
export function createRemoteNetlistContext(state, sessions, { search, applyTiming, refreshHierarchy, logProcess } = {}) {
  let source = null;
  const matches = value => Boolean(value && state.document?.documentId === value.documentId &&
    state.document?.sourceRevision === value.sourceRevision);
  function report(error, details = {}) {
    if (error?.name === "AbortError" || error?.code === "CANCELLED" || wasProviderRequestReported(error)) return;
    try { logProcess?.("error", "navigation", "Could not update live hierarchy", {
      operation: "provider.hierarchy.ui", code: "provider.hierarchy-ui-failed", ...view(), ...details, error }, { onlyIfUnreported: true }); }
    catch { /* Diagnostics cannot interrupt navigation. */ }
  }
  function refresh() { try { refreshHierarchy?.(); } catch (error) { report(error); } }
  function disposeSource(value) {
    try { value?.dispose(); } catch (error) { report(error, { documentId: value.documentId, sourceRevision: value.sourceRevision,
      operation: "provider.source.dispose", code: "provider.source-dispose-failed" }); }
  }
  function view(side = state.compare.active ? state.compare.activeSide || "left" : null) {
    const occurrence = side ? state.compare.occurrenceContexts[side] : state.occurrenceContext;
    const moduleName = side ? state.compare[side + "ModuleName"] : state.currentModule?.name;
    return { documentId: state.document?.documentId, sourceRevision: state.document?.sourceRevision,
      moduleName, rootModuleName: occurrence?.rootModuleName || moduleName,
      occurrencePath: [...(occurrence?.occurrencePath || [])], side, sessionId: side ? `compare:${side}` : "single:primary" };
  }
  const providerPort = Object.freeze({
    readSource: () => state.document,
    readView: () => view(),
    readTimingViews: () => [
      { ...view(null), dataset: state.timing },
      ...["left", "right"].filter(side => state.compare[side + "ModuleName"]).map(side =>
        ({ ...view(side), dataset: state.compare.sideTiming[side] || state.timing }))
    ],
    readRefreshView: () => {
      const current = view(), side = current.side;
      return { moduleName: current.moduleName,
        occurrenceContext: { rootModuleName: current.rootModuleName, occurrencePath: current.occurrencePath },
        transform: { ...(side ? state.compare.transforms[side] : state.transform) },
        viewportFrame: side ? state.compare.viewportFrames[side] : state.viewportFrame,
        viewMode: side ? state.compare.viewModes[side] : state.viewMode,
        focusedRootNodeIds: [...((side ? state.compare.focusedRootNodeIds[side] : state.focusedRootNodeIds) || [])],
        faninDepth: state.faninDepth, fanoutDepth: state.fanoutDepth, coneDepth: state.coneDepth };
    },
    applyTiming: (...args) => applyTiming(...args),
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
    readHierarchy: () => matches(source) ? source.hierarchy : state.design ? buildModuleHierarchy(state.design) : null,
    reportHierarchyFailure: report,
    modules: () => state.design?.modules.map(module => ({ id: module.name, name: module.name,
      active: module === state.currentModule })) || [],
    readNetlist: () => remoteNetlistContext(state.currentSourceLabel, state.currentModule,
      state.occurrenceContext, state.compare, state.document),
    timing: (point, side) => ((side && state.compare.sideTiming[side] || state.timing)?.records || [])
      .filter(record => record.point === point && (!record.module || record.module ===
        (side ? state.compare.graphs[side]?.moduleName : state.currentModule?.name))),
    subscribeSelections: listener => sessions.subscribe(listener)
  };
}

export function remoteNetlistContext(source, module, occurrence, compare, document) {
  return {source, mode:compare.active ? "Compare" : "Single", moduleName:module?.name, occurrence,
    pair:compare.active ? [compare.leftModuleName,compare.rightModuleName] : undefined,
    activeSide:compare.active ? ({left:"A",right:"B"})[compare.activeSide] : undefined,
    documentId:document?.documentId, sourceRevision:document?.sourceRevision};
}
