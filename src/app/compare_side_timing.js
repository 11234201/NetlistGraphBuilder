import { mergeImportedTiming } from "../domains/netlist/timing_import.js";
import { timingForView } from "./compare_source_scope.js";
import { compareModuleLabel } from "../ui/compare_module_options.js";

export function prepareCompareTimingImport(compare, actions, side, timing, label, append) {
  const result = actions?.setCompareSideTiming
    ? actions.setCompareSideTiming(side, timing, label, { append, candidate: Boolean(compare.active) })
    : assignCompareSideTiming(compare, side, timing, label, append);
  return compare.active && result?.commit
    ? { viewCandidate: result, sideTiming: result.compare.sideTiming[side] }
    : { sideTiming: result };
}

export function createCompareSideTiming({ readCompare, elements, readTiming, renderCompareGraphs, renderStats, setStatus,
  readSource = () => ({ pinned: false }) }) {
  function updateCompareSideStatus(side, module, status) {
    const compare = readCompare();
    const header = elements.compareMount.querySelector(`[data-compare-side="${side}"] > header`);
    if (!header) return;
    const source = readSource(side);
    // The header follows the applied module. The picker may hold an unapplied draft.
    if (header.dataset) header.dataset.sourceFile = source.pinned
      ? `${source.scope.designId} · rev ${source.scope.sourceRevision}` : module?.sourceFile || "";
    const timingLabel = source.pinned ? `rev ${source.scope.sourceRevision}${compare.sideTiming?.[side] ? " timing" : " · no timing"}` : timingForView(source, compare.sideTiming?.[side])
      ? (compare.sideTimingLabels?.[side] || "timing override")
      : null;
    const occurrence = compare.occurrenceContexts?.[side];
    const location = occurrence?.occurrencePath?.length
      ? " @ " + [occurrence.rootModuleName, ...occurrence.occurrencePath].join(" / ") : "";
    const base = `${side === "left" ? "A" : "B"} · ${module ? compareModuleLabel(module) : side}${location}`;
    const label = timingLabel ? `${base} · ${timingLabel}` : base;
    const rawDetail = module?.name && module.name !== module.displayName ? `${base}\n${module.name}` : base;
    header.title = timingLabel ? `${rawDetail}\nTiming (${side === "left" ? "A" : "B"}): ${timingLabel}` : rawDetail;
    header.textContent = status === "loading"
      ? `${label} · Loading…`
      : status === "failed" ? `${label} · Failed`
        : status === "cancelled" ? `${label} · Cancelled` : label;
  }

  function updateCompareSideTimingControls() {
    const compare = readCompare();
    for (const [side, statusEl, clearBtn] of [
      ["left", elements.compareLeftTimingStatus, elements.compareLeftClearTimingButton],
      ["right", elements.compareRightTimingStatus, elements.compareRightClearTimingButton]
    ]) {
      const source = readSource(side);
      const sideTiming = timingForView(source, compare.sideTiming?.[side]);
      const label = compare.sideTimingLabels?.[side];
      if (statusEl) {
        const shared = timingForView(source, null, readTiming());
        statusEl.textContent = sideTiming
          ? `${label || "override"} (${sideTiming.instanceCount})`
          : shared ? `shared (${shared.instanceCount})` : "none";
      }
      if (clearBtn) clearBtn.hidden = !sideTiming;
    }
  }

  function setCompareSideTiming(side, timing, label, { append = false, candidate = false } = {}) {
    const compare = readCompare();
    if (side !== "left" && side !== "right") return null;
    const next = {
      sideTiming: { ...compare.sideTiming }, sideTimingLabels: { ...compare.sideTimingLabels },
      timingBadgeChoices: { ...compare.timingBadgeChoices, [side]: {} },
      timingBadgePositions: { ...compare.timingBadgePositions, [side]: {} }
    };
    const dataset = assignCompareSideTiming(next, side, timing, label, append);
    const commit = () => {
      Object.assign(compare, next);
      updateCompareSideTimingControls();
    };
    if (candidate) return { compare: next, commit };
    commit();
    return dataset;
  }

  function clearCompareSideTiming(side, { render = true, onCommitted = null } = {}) {
    const compare = readCompare();
    if (side !== "left" && side !== "right") return;
    if (!compare.sideTiming?.[side]) return;
    const viewCandidate = setCompareSideTiming(side, null, null, { candidate: true });
    if (!render || !compare.active) return viewCandidate.commit();
    return renderCompareGraphs({
      activityOptions: { operation: "compare.timing.clear", title: "Clearing timing override" },
      viewCandidate,
      onCommitted: () => {
        renderStats();
        setStatus(`Cleared ${side === "left" ? "A" : "B"} timing override`);
        onCommitted?.();
      }
    });
  }

  return { updateCompareSideStatus, updateCompareSideTimingControls, setCompareSideTiming, clearCompareSideTiming };
}

export function assignCompareSideTiming(compare, side, timing, label, append) {
  const prev = compare.sideTiming?.[side] || null;
  const prevLabel = compare.sideTimingLabels?.[side];
  const next = append && prev ? mergeImportedTiming(prev, timing) : timing;
  if (compare.sideTiming) compare.sideTiming[side] = next;
  if (compare.sideTimingLabels) {
    compare.sideTimingLabels[side] = append && prev && prevLabel ? `${prevLabel} + ${label}` : label;
  }
  return next;
}
