import { cloneGraphOverrides } from "../domains/netlist/graph_overrides.js";
import { confirmPinHierarchyWorkspace, pinHierarchyQuery } from "./pin_hierarchy_workspace.js";

export function prepareComparePinHierarchy(navigation, workspaceOptions) {
  const { side, target, module } = navigation;
  const opposite = side === "left" ? "right" : "left";
  const occurrenceContexts = { ...workspaceOptions.occurrenceContexts,
    [side]: { rootModuleName: target.rootModuleName, occurrencePath: target.occurrencePath } };
  workspaceOptions.occurrenceContexts = occurrenceContexts;
  workspaceOptions.showPath[side] = null;
  const reset = { nodePositions: new Map(), nodeSizes: new Map(), timingBadgeChoices: {},
    timingBadgePositions: {}, graphOverrides: cloneGraphOverrides() };
  for (const [field, value] of Object.entries(reset)) {
    workspaceOptions[field] = { ...workspaceOptions[field], [side]: value };
  }
  return {
    side,
    prepare({ workspaceInputs, fullGraphs, workerQueries }, compare, bridge) {
      if (workerQueries?.[side]) workerQueries[side].pinTarget = target;
      else workspaceInputs[side] = pinHierarchyQuery(fullGraphs[side], module, target, undefined, workspaceOptions);
      fullGraphs[opposite] = compare.fullGraphs[opposite];
      workspaceInputs[opposite] = bridge.readState(opposite);
    },
    retain(otherSide, compare) {
      if (otherSide === side) return null;
      return { graph: compare.graphs[opposite], fullGraph: compare.fullGraphs[opposite],
        autoGraph: compare.autoGraphs[opposite], scene: compare.scenes[opposite] };
    },
    confirm(results) {
      confirmPinHierarchyWorkspace(results[side === "left" ? 0 : 1].artifact.value, target);
    },
    commit(prepared, state, elements, bridge) {
      state.compare[`${side}ModuleName`] = module.name;
      state.compare.occurrenceContexts = occurrenceContexts;
      (side === "left" ? elements.leftModuleSelect : elements.rightModuleSelect).value = module.name;
      state.compare.fullGraphs = prepared.fullGraphs;
      bridge.setShowPath(side, null);
      bridge.importState(side, { overrides: null });
      bridge.replaceRoots(side, prepared.workspaceInputs[side].focusedRootNodeIds);
      state.compare.timingBadgeChoices = workspaceOptions.timingBadgeChoices;
      state.compare.timingBadgePositions = workspaceOptions.timingBadgePositions;
    }
  };
}
