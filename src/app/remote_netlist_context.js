// Legacy state projection for the remote input boundary. Consumers receive
// narrow queries and a committed-session subscription rather than app state.
export function createRemoteNetlistContext(state, sessions) {
  return {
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
