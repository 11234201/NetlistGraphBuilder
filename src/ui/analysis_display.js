// Display pages are zero-based. Command adapters keep their one-based protocol.
export function analysisRange(count, requested, size) {
  const pages = Math.max(1, Math.ceil(count / size));
  const page = Math.min(pages - 1, Math.max(0, Math.floor(Number(requested) || 0)));
  return { page, pages, start: page * size, end: Math.min(count, (page + 1) * size) };
}

export function analysisPageOf(items, id, size) {
  const index = items.findIndex(item => item.id === id);
  return index < 0 ? -1 : Math.floor(index / size);
}

const statusNames = new Map([
  ["idle", "Waiting to analyze"], ["running", "Analyzing…"], ["complete", "Analysis complete"],
  ["partial", "Partial results"], ["cancelled", "Analysis cancelled"], ["error", "Analysis unavailable"]
]);
export const analysisStatusText = status => statusNames.get(status) || status;

// Keep the same direction until a boundary disables it, then use its peer.
export function analysisPagerTarget(candidates, ordinal) {
  const preferred = candidates[ordinal];
  return preferred && !preferred.disabled ? preferred : candidates.find(button => !button.disabled);
}
