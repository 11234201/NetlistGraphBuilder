import { createCompareCommands } from "./remote_compare_commands.js";

export function createCompareRemotePort({ state, elements, services, enterCompareView, applyCompareSelection,
  exitCompareView, clearCompareSideTiming, handleCompareOutputChange }) {
  return createCompareCommands({
    modules: () => (state.design?.modules || []).map(module => module.name),
    controls: () => elements,
    enter: enterCompareView, apply: applyCompareSelection,
    exit: () => services.runViewHistoryTransaction({ label: "Exit Compare" }, () => exitCompareView()),
    clearTiming: clearCompareSideTiming,
    changeOutput: (event, depth) => services.runViewHistoryTransaction({ label: "Compare output" },
      () => handleCompareOutputChange(event, depth)),
    setSide(side) {
      services.compareViewSessions.setActiveSide(side);
      services.updateViewControls();
    },
    summary: () => state.compare.analysis,
    read: () => ({
      active: state.compare.active, applied: { A: state.compare.leftModuleName, B: state.compare.rightModuleName },
      draft: { A: elements.leftModuleSelect.value, B: elements.rightModuleSelect.value },
      side: ({ left: "A", right: "B" })[state.compare.activeSide] || null,
      split: state.compare.layout, syncViewport: state.compare.synchronized,
      syncSelection: state.compare.selectionSynchronized, syncRoots: state.compare.focusedRootsSynchronized,
      timing: { A: state.compare.sideTimingLabels.left || null, B: state.compare.sideTimingLabels.right || null },
      output: state.compare.outputName, depth: state.coneDepth
    })
  });
}
