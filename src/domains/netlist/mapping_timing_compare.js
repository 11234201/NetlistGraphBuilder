// Compare numerical path slack only in matching, fresh STA contexts. Each
// revision keeps its own critical path; this is not path/equivalence matching.
export function compareSnapshotPathSlack(left, right, from, to) {
  const unavailable = reason => Object.freeze({ comparable: false, reason });
  if (!left || !right) return unavailable("Timing is unavailable for one or both snapshots");
  if (left.allowCriticalHighlight === false || right.allowCriticalHighlight === false)
    return unavailable("Snapshot timing is stale or does not match its source");
  const a = left.providerBinding, b = right.providerBinding;
  const matches = (binding, scope) => binding && binding.designId === scope.designId && binding.sourceRevision === scope.sourceRevision &&
    binding.moduleName === scope.moduleName && binding.rootModuleName === scope.rootModuleName &&
    JSON.stringify(binding.occurrencePath) === JSON.stringify(scope.occurrencePath);
  if (!matches(a, from) || !matches(b, to)) return unavailable("Timing belongs to another snapshot occurrence");
  if (!a.corner || !a.mode || a.corner !== b.corner || a.mode !== b.mode || a.unit !== b.unit || left.unit !== "ns" || right.unit !== "ns")
    return unavailable("STA corner, mode or unit does not match");
  const worst = dataset => {
    let result;
    for (const path of dataset.paths || []) if (Number.isFinite(path.slack)) result = result === undefined ? path.slack : Math.min(result, path.slack);
    return result;
  };
  const before = worst(left), after = worst(right);
  if (!Number.isFinite(before) || !Number.isFinite(after)) return unavailable("No numerical path slack is available");
  const delta = after - before;
  if (!Number.isFinite(delta)) return unavailable("Slack difference exceeds the supported numeric range");
  return Object.freeze({ comparable: true, corner: a.corner, mode: a.mode, unit: "ns", left: before, right: after, delta });
}
