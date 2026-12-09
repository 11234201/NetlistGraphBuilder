import { measureLegacyLayoutGraph } from "../../layout/legacy_measurement.js";
import { normalizeLayoutPolicy } from "../../layout/layoutPolicy.js";
import { normalizeNetlistPresentationPolicy } from "./netlist_presentation_policy.js";
import { prepareNetlistSymbolGeometry } from "./netlist_symbol_strategy.js";
import { prepareBusAdapterGeometry } from "./netlist_bus_adapter_geometry.js";
import { buildDffOrderChains } from "./dff_order_chains.js";

const COMPACT_BOUNDARIES = new Set(["input", "output", "focus-input", "focus-output"]);

// Resolve symbol and terminal semantics before entering the neutral layout API.
export function measureNetlistGraph(graph, options = {}) {
  // Reuse the owning visual-spacing policy; a target's pin pitch remains an
  // alignment preference, never permission to shrink a boundary's real box.
  const vertical = normalizeLayoutPolicy({ spacing: { cellSpacing: options.cellSpacing } }).spacing.cellSpacing;
  const nodeSpacing = new Map(graph.nodes.filter(node => COMPACT_BOUNDARIES.has(node.kind))
    .map(node => [node.id, { vertical }]));
  const { gateSymbolMode } = normalizeNetlistPresentationPolicy(options.presentationPolicy);
  return measureLegacyLayoutGraph(graph, { ...options, nodeSpacing,
    orderChains: buildDffOrderChains(graph), respectExistingSize: false,
    prepareNodeGeometry: (node, pitch) =>
      prepareBusAdapterGeometry(node) ?? prepareNetlistSymbolGeometry(node, gateSymbolMode, pitch) });
}
