import { recommendModulePair } from "../analysis/moduleCompare.js";
import { scopedPresentationPolicy } from "./netlist_presentation_scope.js";
import { providerNavigationModule } from "./provider_navigation.js";
import { comparePairChanged, sameCompareTarget } from "./compare_pair_scope.js";

const sides = ["left", "right"];
const bySide = read => Object.fromEntries(sides.map(side => [side, read(side)]));

// Resolve the target pair against its saved workspace without replacing either
// live session. Side Timing belongs to a side, not to the saved module pair.
export function preparePairCandidate(state, leftModule, rightModule,
  { createCompareState, restoreCompareWorkspace, occurrencePair, mergedPair }) {
  const { compare, compareWorkspaces, presentationPolicy, timing } = state;
  const changed = !mergedPair?.retainWorkspace && (Boolean(occurrencePair) || comparePairChanged(state, leftModule.name, rightModule.name));
  const next = changed ? createCompareState(compare) : compare;
  const targets = occurrencePair || mergedPair;
  if (changed && !targets) restoreCompareWorkspace({ compare: next, compareWorkspaces }, leftModule.name, rightModule.name);
  const occurrenceContexts = targets ? bySide(side => targets[side].occurrencePath.length
    ? { rootModuleName: targets[side].rootModuleName, occurrencePath: [...targets[side].occurrencePath] }
    : null) : next.occurrenceContexts;
  // File reports belong to their side. A live overlay belongs to an
  // occurrence, including when returning to a bare definition.
  const resetTiming = occurrencePair || changed && state.document?.model?.provider;
  if (resetTiming) next.sideTiming = bySide(side =>
    compare.sideTiming?.[side]?.providerBinding ? null : compare.sideTiming?.[side] ?? null);
  return {
    compare: {
      leftModule, rightModule, outputName: next.outputName, forceWhole: next.wholeRequested,
      ...(resetTiming && { sideTiming: next.sideTiming, timing: timing?.providerBinding ? null : timing }),
      showPath: next.showPath, viewModes: next.viewModes, occurrenceContexts,
      focusedRootNodeIds: next.focusedRootNodeIds, activeFocusedRootNodeId: next.activeFocusedRootNodeId,
      presentationPolicies: bySide(side => scopedPresentationPolicy(presentationPolicy, next.presentationPolicies[side])),
      nodePositions: next.nodePositions, nodeSizes: next.nodeSizes, graphOverrides: next.graphOverrides,
      timingBadgeChoices: next.timingBadgeChoices, timingBadgePositions: next.timingBadgePositions
    },
    // Reapplying the same visible pair should retain camera changes made while
    // layout runs. The presentation reads the current camera at preflight.
    viewportData: changed || !compare.active ? bySide(side => ({
      transform: next.transforms[side], viewportFrame: next.viewportFrames[side]
    })) : undefined
  };
}

// A hidden Compare mount has no layout box. Use its visible sibling for the
// first frame and let the shared ResizeObserver reconcile the final grid size.
export function compareCandidateRect(elements, layout) {
  const rect = elements.mount?.getBoundingClientRect?.();
  if (!rect?.width || !rect.height) return undefined;
  return { x: rect.x, y: rect.y, left: rect.left, top: rect.top,
    width: layout === "horizontal" ? rect.width / 2 : rect.width,
    height: layout === "horizontal" ? rect.height : rect.height / 2 };
}

export function createCompareViewActions({
  elements, readCompareSource, readCompare, readModule, readPair, readSingle, findDesignModule,
  dispatchSingle, dispatchSide, runHistory, setStatus, renderCompareModuleOptions, renderCompareGraphs,
  commitSelection, commitExit, renderSingle, choosePeer, log
}) {
  function handleCompareOutputChange(event, coneDepth = null) {
    const outputName = event.target.value || null;
    const commit = () => {
      readCompare().outputName = outputName;
      readCompare().wholeRequested = !outputName;
      if (coneDepth !== null) dispatchSingle({ type: "view.coneDepth.set", coneDepth });
      for (const side of ["left", "right"]) {
        if (readCompare().viewModes?.[side] === "hierarchy-overview") {
          dispatchSide(side, { type: "view.mode.set", viewMode: "whole" });
        }
        dispatchSide(side, { type: "focus.clear" });
      }
      elements.coneDepthInput.disabled = !outputName;
      if (coneDepth !== null) elements.coneDepthInput.value = String(coneDepth);
    };
    if (!readCompare().active) return commit();
    const restore = () => {
      if (event.target.value === (outputName || "")) event.target.value = readCompare().outputName || "";
    };
    return renderCompareGraphs({
      activityOptions: { operation: "compare.output", title: outputName ? "Preparing output cone" : "Preparing whole modules",
        targetId: "compareOutputSelect" },
      viewCandidate: { compare: { outputName, forceWhole: !outputName, ...(coneDepth !== null && { coneDepth }),
        viewModes: { left: null, right: null }, focusedRootNodeIds: { left: [], right: [] },
        activeFocusedRootNodeId: { left: null, right: null } }, commit },
      onCancelled: restore, onFailed: restore
    });
  }

  // A remote Enter or a second choice can start preparing the same source
  // before Compare becomes active. Only the latest picker can submit a pair.
  let pendingPicker;
  function enterCompareView({ interactive = false } = {}) {
    pendingPicker?.abort();
    const { document, modules, pinned } = readCompareSource("left");
    const local = !pinned && !document?.model?.provider;
    const left = readModule() || modules[0];
    const peers = modules.filter(module => module !== left);
    if (!left || !peers.length) {
      setStatus(interactive && local && left
        ? "Use File → Add design file(s)… to add a second module, then click Compare."
        : "Compare requires at least two modules");
      return;
    }
    const suggested = recommendModulePair(modules, left.name);
    if (interactive && local && !suggested && peers.length > 1 &&
        peers.some(peer => peer.sourceFile && peer.sourceFile !== left.sourceFile)) {
      return choose();
    }
    return open(suggested || peers[0]);

    function currentSource() {
      const current = readCompareSource("left");
      return !readCompare().active && current.document === document &&
        (readModule() || current.modules[0]) === left ? current : null;
    }
    async function choose() {
      const picker = new AbortController();
      pendingPicker = picker;
      let right;
      try { right = await choosePeer(left, peers, picker.signal); }
      catch (error) {
        if (picker.signal.aborted || !currentSource() || error?.name === "AbortError") return;
        log("error", "ui", "Could not open the module picker", { operation: "compare.choose-peer",
          code: "compare.choose-peer.failed", error, documentId: document?.documentId,
          documentRevision: document?.sourceRevision, moduleName: left.name, side: "right" });
        setStatus("Could not choose module B. Try Compare again.");
        return;
      } finally {
        if (pendingPicker === picker) pendingPicker = null;
      }
      if (!picker.signal.aborted && right && currentSource()?.modules.includes(right)) return open(right);
    }

    function open(right) {
      showPair(left.name, right.name);
      return applyCompareSelection();
    }
  }

  function showPair(leftName, rightName) {
    renderCompareModuleOptions();
    if (leftName) elements.leftModuleSelect.value = leftName;
    if (rightName) elements.rightModuleSelect.value = rightName;
  }

  function assignCompareSideModule(options = {}) {
    pendingPicker?.abort();
    // The staged pair already resolved both occurrences against the merged
    // design. The module selectors alone cannot distinguish them.
    if (options.merged) {
      const { leftModule, rightModule, occurrenceContexts } = options.merged;
      showPair(leftModule.name, rightModule.name);
      return commitSelection(leftModule, rightModule, occurrenceContexts, options.retainWorkspace);
    }
    showPair(options.leftModuleName, options.rightModuleName);
    const left = findDesignModule(elements.leftModuleSelect.value);
    const right = findDesignModule(elements.rightModuleSelect.value);
    if (!left || !right || left === right) {
      const error = new Error("Choose two different modules to compare");
      setStatus(error.message);
      options.onFailed?.(error);
      return;
    }
    return applyCompareSelectionImpl(options);
  }

  function applyCompareSelection(options = {}) {
    if (options.historyMode === "restore") return applyCompareSelectionImpl(options);
    return runHistory({ label: "Compare selection" }, () => applyCompareSelectionImpl(options));
  }

  function applyCompareSelectionImpl(options = {}) {
    pendingPicker?.abort();
    const pair = options.occurrencePair || options.restoredPair;
    if (pair && (readCompare().active || (options.occurrencePair &&
        (!pair.left?.occurrencePath?.length || !pair.right?.occurrencePath?.length)) ||
        sameCompareTarget(pair.left, pair.right))) {
      throw Object.assign(new Error("Choose two distinct instances in Single"), { code: "hierarchy.invalid-pair" });
    }
    const resolve = side => {
      const name = pair ? pair[side].moduleName : elements[side + "ModuleSelect"].value;
      return readCompareSource(side).modules.find(module => module.name === name) ||
        (pair && providerNavigationModule(readModule(), name));
    };
    const left = resolve("left"), right = resolve("right");
    if (!left || !right || (left.name === right.name && !pair && !options.allowSameUnit && !readCompareSource("left").pinned)) {
      setStatus("Choose two different modules to compare");
      return;
    }
    if (options.deferRender) return commitSelection(left, right);
    const entering = !readCompare().active;
    const restore = () => {
      if (elements.leftModuleSelect.value === left.name && elements.rightModuleSelect.value === right.name) {
        elements.leftModuleSelect.value = readCompare().leftModuleName || "";
        elements.rightModuleSelect.value = readCompare().rightModuleName || "";
      }
    };
    const candidate = readPair(left, right, pair);
    return renderCompareGraphs({
      signal: options.signal,
      activityOptions: { operation: entering ? "compare.enter" : "compare.apply",
        title: entering ? "Opening Compare" : "Applying Compare modules", targetId: entering ? "compareButton" : "applyCompareButton" },
      viewCandidate: { ...candidate, commit: () => {
        commitSelection(left, right, pair ? candidate.compare.occurrenceContexts : undefined);
        if (pair) showPair(left.name, right.name);
      } },
      onCommitted: options.onCommitted,
      onFailed(error) { restore(); options.onFailed?.(error); },
      onCancelled() { restore(); options.onCancelled?.(); }
    });
  }

  function exitCompareView(options = {}) {
    if (options.deferSingleRender) return commitExit();
    const single = readSingle();
    return renderSingle({
      signal: options.signal,
      activityOptions: { operation: "compare.exit", title: "Returning to Single", targetId: options.target?.id || "compareButton" },
      viewCandidate: { single: {}, commit: commitExit,
        viewportRect: elements.compareMount.getBoundingClientRect?.(),
        viewportData: { transform: single.viewport, viewportFrame: single.viewportFrame } }
    });
  }

  return { handleCompareOutputChange, enterCompareView, applyCompareSelection, applyCompareSelectionImpl,
    assignCompareSideModule, exitCompareView };
}
