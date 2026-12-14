import { createInspectionDetailWarnings } from "./attribute_inspection_log.js";

export function createInspectionBoundary({ readGraph, readDetails, report }) {
  const warnings = createInspectionDetailWarnings(report);
  return function render(side, kind, id, operation) {
    const graph = readGraph(side), key = [side, kind, id];
    try {
      const result = operation();
      warnings.recover(graph, key);
      return result;
    } catch (error) {
      const details = readDetails();
      details.className = "details-empty";
      details.textContent = "Details unavailable for this selection.";
      warnings.warn(graph, key, error, {
        operation: "netlist.inspector.selection", code: "netlist.selection-details-unavailable",
        side, moduleName: graph?.moduleName, objectKind: kind, objectId: id,
        outcome: "selection retained, previous links cleared"
      });
    }
  };
}
