import { inspectGraphPortGroup } from "../analysis/graphInspector.js";
import { findGraphNodeByName } from "../domains/netlist/graph_object_refs.js";
import { bindObjectDetailsPanel, renderObjectDetails } from "../ui/objectDetailsPanel.js";

export function createNetlistPortInspection({ readSelection, readGraph, readHierarchyContext, readOptions,
  readDetails, inspectAnalysis, updateCellDefinitionControls }) {
  return {
    resolveSource(side, node) {
      const selected = readSelection?.(side);
      return selected && selected.kind !== "net"
        ? findGraphNodeByName(readGraph(side), selected.kind, selected.localId, selected.occurrencePath) || node : node;
    },
    renderGroup(side, node) {
      const selected = readSelection?.(side);
      if (!selected || !["port", "input", "output"].includes(selected.kind)) return false;
      const inspection = inspectGraphPortGroup(readGraph(side), selected.localId, node?.kind,
        { hierarchyContext: side ? null : readHierarchyContext(), occurrencePath: selected.occurrencePath });
      if (!inspection) return false;
      const label = inspection.summary.find(([key]) => key === "Name")[1];
      const identity = { kind: "port", id: selected.localId, label,
        ref: { name: selected.localId, occurrencePath: selected.occurrencePath } };
      inspectAnalysis?.(side, null);
      if (!side) updateCellDefinitionControls(null);
      const details = readDetails();
      details.className = "details-block";
      details.innerHTML = renderObjectDetails(inspection, readOptions(identity, side));
      bindObjectDetailsPanel(details, inspection);
      return true;
    }
  };
}
