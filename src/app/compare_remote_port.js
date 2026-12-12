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

export function assignCompareModules({ options, elements, findModule, renderModuleOptions, applySelection, setStatus }) {
  renderModuleOptions();
  if (options.leftModuleName) elements.leftModuleSelect.value = options.leftModuleName;
  if (options.rightModuleName) elements.rightModuleSelect.value = options.rightModuleName;
  const left = findModule(elements.leftModuleSelect.value);
  const right = findModule(elements.rightModuleSelect.value);
  if (!left || !right || left === right) {
    const error = new Error("Choose two different modules to compare");
    setStatus(error.message);
    options.onFailed?.(error);
    return;
  }
  return applySelection(options);
}
