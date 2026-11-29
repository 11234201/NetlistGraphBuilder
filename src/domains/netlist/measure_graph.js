import { measureLegacyLayoutGraph } from "../../layout/legacy_measurement.js";
import { normalizeLayoutPolicy } from "../../layout/layoutPolicy.js";

const COMPACT_BOUNDARIES = new Set(["input", "output", "focus-input", "focus-output"]);

// The schematic projection retains its established symbol dimensions. Resolve
// all symbol/terminal semantics here before entering the neutral layout API.
export function measureNetlistGraph(graph, options = {}) {
  // Reuse the owning visual-spacing policy; a target's pin pitch remains an
  // alignment preference, never permission to shrink a boundary's real box.
  const vertical = normalizeLayoutPolicy({ spacing: { cellSpacing: options.cellSpacing } }).spacing.cellSpacing;
  const nodeSpacing = new Map(graph.nodes.filter(node => COMPACT_BOUNDARIES.has(node.kind))
    .map(node => [node.id, { vertical }]));
  return measureLegacyLayoutGraph(graph, { ...options, nodeSpacing, respectExistingSize: false });
}
