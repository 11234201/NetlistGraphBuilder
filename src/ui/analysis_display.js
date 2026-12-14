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
export const hasAnalysisResults = status => status === "complete" || status === "partial";

// Only retain the inputs of the last successful commit on each mounted panel.
export function panelPage(previous, inputs, build) {
  if (previous?.inputs?.length === inputs.length &&
      inputs.every((value, i) => value === previous.inputs[i])) return previous;
  return { inputs, markup: build() };
}

export function analysisBounds(ids, nodesById) {
  let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity;
  for (const id of ids) {
    const node = nodesById.get(id);
    if (!node) continue;
    x = Math.min(x, node.x);
    y = Math.min(y, node.y);
    right = Math.max(right, node.x + node.width);
    bottom = Math.max(bottom, node.y + node.height);
  }
  return [x, y, right, bottom].every(Number.isFinite) ? { x, y, width: right - x, height: bottom - y } : null;
}

// Keep the same direction until a boundary disables it, then use its peer.
export function analysisPagerTarget(candidates, ordinal) {
  const preferred = candidates[ordinal];
  return preferred && !preferred.disabled ? preferred : candidates.find(button => !button.disabled);
}
