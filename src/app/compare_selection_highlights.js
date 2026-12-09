import { findGraphNetEdges, findGraphNodesByName, findGraphPinSelection } from "../domains/netlist/graph_object_refs.js";
import { getCompareNetCounterpartName } from "../domains/netlist/compare_objects.js";
import { matchesSchematicNet, paintSchematicSelection } from "../ui/schematic_selection_controller.js";

// A counterpart highlight is a visual match. Only the explicitly selected
// object belongs to that side's ViewSession.
export function renderCompareSelectionHighlights({ compare, elements, readSelection, escape }) {
  const active = compare.selectedSide ? readSelection(compare.selectedSide) : null;
  const activeGraph = compare.graphs[compare.selectedSide];
  for (const side of ["left", "right"]) {
    const mount = side === "left" ? elements.leftMount : elements.rightMount;
    for (const old of mount.querySelectorAll(".is-selected,.is-compare-counterpart")) {
      old.classList.remove("is-selected", "is-compare-counterpart");
    }
    const graph = compare.graphs[side];
    function highlight(ref, className) {
      if (!ref) return;
      if (ref.kind === "net") {
        const ids = new Set(findGraphNetEdges(graph, ref.localId).map(edge => edge.id));
        for (const edge of mount.querySelectorAll(".edge")) {
          if (matchesSchematicNet(edge, ref.localId, ids)) edge.classList.add(className);
        }
      } else {
        for (const node of findGraphNodesByName(graph, ref.kind, ref.localId, ref.occurrencePath)) {
          if (className === "is-selected" && ref.terminalId) {
            paintSchematicSelection(mount, node.id, null, findGraphPinSelection(graph, node.id, ref.terminalId));
          } else mount.querySelector(`[data-node-id="${escape(node.id)}"]`)?.classList.add(className);
        }
      }
    }
    highlight(readSelection(side), "is-selected");
    if (side === compare.selectedSide) continue;
    if (active?.kind === "net") {
      const localId = getCompareNetCounterpartName(activeGraph, graph, active.localId);
      if (localId) highlight({ ...active, localId }, "is-compare-counterpart");
    } else highlight(active, "is-compare-counterpart");
  }
}
