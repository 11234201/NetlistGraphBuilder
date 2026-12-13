import { createSingleQueryCandidate, fitViewport } from "./view_query_candidate.js";
import { resetCompareRootViewport } from "./compare_sync_settings.js";
import { normalizeViewDepth } from "../contracts/view_query.js";
import { mergeViewEffects } from "../application/view_effects.js";
import { shouldUseSearchFirst } from "../domains/netlist/netlist_graph_projection.js";

export function stageSingleFocus({ command, state, services, options }) {
  const bridge = services.singleViewSession;
  let proposal = createSingleQueryCandidate(bridge, state.fullGraph, [command]);
  if (proposal.result.rejected) {
    options.onRejected?.(proposal.result.rejected);
    return proposal.result;
  }
  if (["focus.clear", "focus.remove"].includes(command.type) && !proposal.single.focusedRootNodeIds.length) {
    proposal = createSingleQueryCandidate(bridge, state.fullGraph, [command,
      { type: "view.mode.set", viewMode: shouldUseSearchFirst(state.currentModule) ? "search-first" : "whole" }]);
  }
  const effects = mergeViewEffects(...proposal.results.map(item => item.effects));
  const result = { ...proposal.result, effects };
  const publish = () => { proposal.commit(); options.onAccepted?.(result); };
  if (!effects.layout && bridge.isWorkspaceReady()) {
    publish();
    services.updateViewControls();
    (options.onUnchanged || options.onRendered)?.(state.graph);
  } else {
    services.renderCurrentModuleGraph({
      activityOptions: { operation: command.type, title: "Updating Focused roots" },
      viewCandidate: { single: proposal.single, viewportData: fitViewport, commit: publish },
      onRendered: options.onRendered, onCancelled: options.onCancelled, onFailed: options.onFailed
    });
  }
  return result;
}

export function stageCompareRoots(compare, services, side, changes, mode, depths = {}) {
  const whole = mode === "whole";
  const roots = { ...compare.focusedRootNodeIds };
  const active = {};
  const viewModes = {};
  const viewportData = {};
  const changeDepths = Object.keys(depths).length > 0;
  const unchanged = !changeDepths && !mode && changes.every(({ side, rootNodeIds, activeRootNodeId }) => {
    const current = roots[side] || [];
    return current.length === rootNodeIds.length && current.every((id, i) => id === rootNodeIds[i]) &&
      services.compareViewSessions.readState(side).viewMode === (rootNodeIds.length ? "focused" : "whole") &&
      (!rootNodeIds.length || activeRootNodeId === compare.activeFocusedRootNodeId?.[side]);
  });
  if (unchanged && !compare.outputName && services.compareViewSessions.isWorkspaceReady()) return;
  for (const change of changes) {
    roots[change.side] = change.rootNodeIds;
    active[change.side] = change.activeRootNodeId;
    viewModes[change.side] = change.rootNodeIds.length ? "focused" : "whole";
  }
  if (whole) viewportData.left = viewportData.right = fitViewport;
  else resetCompareRootViewport(compare, side, key => { viewportData[key] = fitViewport; });
  services.renderCompareGraphs({
    activityOptions: { operation: whole ? "view.mode.whole" : "view.mode.focused", title: whole ? "Switching to Whole" : "Updating Focused roots",
      targetId: whole ? "wholeViewButton" : "focusedViewButton" },
    viewCandidate: {
      compare: { focusedRootNodeIds: roots, activeFocusedRootNodeId: active, outputName: null,
        viewModes, ...depths, ...(whole && { forceWhole: true }) },
      viewportData,
      commit() {
        if (changeDepths) services.singleViewSession.dispatch({ type: "view.depths.set", ...depths });
        for (const change of changes) {
          const { side, rootNodeIds, activeRootNodeId } = change;
          const bridge = services.compareViewSessions;
          if (!rootNodeIds.length) bridge.dispatch(side, { type: "view.mode.set", viewMode: "whole" });
          bridge.replaceRoots(side, rootNodeIds, activeRootNodeId);
        }
        compare.outputName = null;
        if (whole) compare.wholeRequested = true;
      }
    }
  });
}

export function stageDepth({ state, elements, services, cone, target }) {
  const depth = input => normalizeViewDepth(Math.floor(Number(input.value) || 0), 0);
  const command = cone ? { type: "view.coneDepth.set", coneDepth: normalizeViewDepth(Number(target.value) || 1, 3, 1) }
    : { type: "view.depths.set", faninDepth: depth(elements.faninDepthInput), fanoutDepth: depth(elements.fanoutDepthInput) };
  const candidate = createSingleQueryCandidate(services.singleViewSession, state.fullGraph, [command]);
  const sync = () => {
    elements.coneDepthInput.value = String(state.coneDepth);
    elements.faninDepthInput.value = String(state.faninDepth);
    elements.fanoutDepthInput.value = String(state.fanoutDepth);
  };
  const compare = state.compare.active;
  const affectsView = cone ? compare && state.compare.outputName : compare
    ? Object.values(state.compare.focusedRootNodeIds).some(roots => roots.length) : state.viewMode === "focused";
  const commit = () => { candidate.commit(); sync(); };
  if (!affectsView || !candidate.result.effects.layout) {
    commit();
    services.persistSession();
  } else {
    const { coneDepth, faninDepth, fanoutDepth } = candidate.single;
    const render = compare ? services.renderCompareGraphs : services.renderCurrentModuleGraph;
    render({
      activityOptions: { operation: command.type, title: "Changing depth",
        targetId: cone ? "coneDepthInput" : target?.id || "faninDepthInput" },
      viewCandidate: { [compare ? "compare" : "single"]: { coneDepth, faninDepth, fanoutDepth },
        ...(!compare && { viewportData: fitViewport }), commit },
      onFailed: sync, onCancelled: sync
    });
  }
  return candidate.result;
}
