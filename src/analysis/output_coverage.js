import { formatConnectionRange } from "./signal_connection_summaries.js";

// Indices are in declaration order. Preserve ascending and disjoint selections,
// including negative indices, without parsing a display or escaped name.
export function formatPortSelection(indices, limit = Infinity) {
  const ranges = [];
  for (let start = 0; start < indices.length;) {
    if (ranges.length === limit) return `${indices.length} bits`;
    let end = start;
    while (end + 1 < indices.length && Math.abs(indices[end + 1] - indices[end]) === 1) end++;
    ranges.push(formatConnectionRange(indices[start], indices[end]));
    start = end + 1;
  }
  return ranges.join(",");
}

// Read the projection for this declaration and occurrence only. Its bits are
// independent of the selected bit and of any links filtered by Route net.
export function displayedOutputCoverage(node, displayGraph) {
  if (node.kind !== "output" || !(node.ref?.range?.width > 1)) return null;
  if (!displayGraph) return node.outputCoverage;
  const name = node.ref.parentName || node.ref.name;
  const path = node.ref.occurrencePath || [];
  return displayGraph.nodes.find(item => item.kind === "output" && item.outputCoverage &&
    (item.ref.parentName || item.ref.name) === name && (item.ref.occurrencePath?.length || 0) === path.length &&
    path.every((segment, i) => item.ref.occurrencePath[i] === segment))?.outputCoverage;
}

export function inspectOutputCoverage(coverage, members, connections) {
  const { declaredWidth, visible, driven, undriven } = coverage;
  const outputCoverage = { declaredWidth, visibleWidth: visible.length, visible: formatPortSelection(visible),
    driven: formatPortSelection(driven), undriven: formatPortSelection(undriven) };
  const coverageRows = [["Declared width", `${declaredWidth} bits`], ["Visible", outputCoverage.visible],
    ["Driven", outputCoverage.driven], ["Undriven", outputCoverage.undriven]];
  const missing = new Set(undriven), shown = new Set(visible);
  // Keep the original placeholder links for precise source queries, with an
  // explicit status on the newly built rows for remote and local consumers.
  for (const [index, node] of members.entries()) {
    const bit = node.ref.bitIndex;
    if (missing.has(bit)) Object.assign(connections[index], { undriven: true, visible: shown.has(bit) });
  }
  return { outputCoverage, coverageRows };
}
