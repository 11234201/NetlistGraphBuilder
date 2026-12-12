import { importViewState } from "./view_state_import.js";
import { preparePairCandidate } from "./compare_view_candidate.js";
import { areStructuredValuesEqual } from "../foundation/structured_value.js";
import { normalizeSingleViewMode } from "./singleViewMode.js";
import { normalizeNetlistPresentationPolicy } from "../domains/netlist/netlist_presentation_policy.js";
import { scopedPresentationPolicy } from "./netlist_presentation_scope.js";

const bySide = read => Object.fromEntries(["left", "right"].map(side => [side, read(side)]));
const depths = ({ coneDepth, faninDepth, fanoutDepth }) => ({ coneDepth, faninDepth, fanoutDepth });

export function changedPresentationSetting(previous, next) {
  return previous?.connectionMode !== next?.connectionMode ? "connectionMode"
    : previous?.gateSymbolMode !== next?.gateSymbolMode ? "gateSymbolMode" : null;
}

// Exclude only the selection, camera, synchronization and panel settings.
// Those operations can still reuse a valid mounted workspace immediately.
export function sameHistoryComputation(current, entry) {
  const dependencies = value => {
    const source = value.compare || value;
    return [value.kind, depths(value), value.presentationPolicy, value.moduleName,
      source.showPath, source.focusedRootNodeIds, source.focusedRootRefs, source.activeFocusedRootNodeId, source.overrides,
      value.compare ? [source.leftModuleName, source.rightModuleName, source.occurrenceContexts,
        source.viewModes, source.outputName, source.wholeRequested, source.presentationPolicies, source.snapshotScopes]
        : [value.viewMode, value.occurrenceContext]];
  };
  return areStructuredValuesEqual(dependencies(current), dependencies(entry));
}

export function singleHistoryCandidate(state, entry) {
  const module = state.document.model.modules.find(value => value.name === entry.moduleName);
  const saved = state.moduleWorkspaces.get(module.name);
  return {
    single: {
      module, ...depths(entry), ...importViewState({ overrides: entry.overrides || null }).overrides,
      ...(module.name !== state.currentModule.name && {
        timingBadgeChoices: saved?.timingBadgeChoices || {}, timingBadgePositions: saved?.timingBadgePositions || {}
      }),
      occurrenceRootModuleName: entry.occurrenceContext?.rootModuleName || null,
      occurrencePath: entry.occurrenceContext?.occurrencePath || null,
      viewMode: normalizeSingleViewMode(entry.viewMode), showPath: entry.showPath || null,
      focusedRootNodeIds: entry.focusedRootNodeIds || [], activeFocusedRootNodeId: entry.activeFocusedRootNodeId || null,
      coneRootNodeId: entry.focusedRootNodeIds?.[0] || null,
      presentationPolicy: entry.presentationPolicy ? normalizeNetlistPresentationPolicy(entry.presentationPolicy) : state.presentationPolicy,
      legacyJoinPlacement: entry.viewportFrame === undefined
    },
    viewportData: { transform: entry.transform, viewportFrame: entry.viewportFrame }
  };
}

export function compareHistoryCandidate(state, entry, readSource, pairServices) {
  const { compare } = entry;
  const modules = bySide(side => readSource(side).modules.find(module => module.name === compare[side + "ModuleName"]));
  const pair = preparePairCandidate(state, modules.left, modules.right, pairServices).compare;
  const policy = entry.presentationPolicy ? scopedPresentationPolicy(entry.presentationPolicy, state.presentationPolicy) : state.presentationPolicy;
  const overrides = bySide(side => importViewState({ overrides: compare.overrides?.[side] || null }).overrides);
  return {
    compare: {
      ...pair, ...depths(entry),
      layout: compare.layout, occurrenceContexts: compare.occurrenceContexts || {},
      outputName: compare.outputName || null, forceWhole: compare.wholeRequested === true,
      viewModes: compare.viewModes || {}, showPath: compare.showPath || {},
      focusedRootNodeIds: compare.focusedRootNodeIds || {}, activeFocusedRootNodeId: compare.activeFocusedRootNodeId || {},
      presentationPolicies: bySide(side => scopedPresentationPolicy(policy, compare.presentationPolicies?.[side] || entry.presentationPolicy)),
      nodePositions: bySide(side => overrides[side].nodePositions), nodeSizes: bySide(side => overrides[side].nodeSizes),
      graphOverrides: bySide(side => overrides[side].graphOverrides)
    },
    viewportData: bySide(side => ({ transform: compare.transforms[side], viewportFrame: compare.viewportFrames[side] }))
  };
}
