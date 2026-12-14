import { writeProcessLogSafely } from "./processLog.js";

export function createInspectionBoundary({ readGraph, readDetails, report }) {
  const track = createInspectionFailures(report);
  return function render(side, kind, id, operation) {
    return track(readGraph(side), side, [kind, id], failure => {
      try { return operation(); }
      catch (error) {
        const details = readDetails();
        details.className = "details-empty";
        details.textContent = "Details unavailable for this selection.";
        failure(error, {
          operation: "netlist.inspector.selection", code: "netlist.selection-details-unavailable",
          objectKind: kind, objectId: id, outcome: "selection retained, previous links cleared"
        });
      }
    });
  };
}

// Each operation owns its own history. Retain neither old graphs nor an
// unbounded set of object names from a large document.
export function shouldReportInspectionFailure(recent, graph, key, error) {
  if (error?.name === "AbortError" || error?.code === "CANCELLED") return false;
  if (!graph || !key) return true;
  let keys = recent.get(graph);
  if (!keys) { keys = new Set(); recent.set(graph, keys); }
  if (keys.has(key)) return false;
  if (keys.size >= 32) keys.delete(keys.values().next().value);
  keys.add(key);
  return true;
}

export function createInspectionFailures(report) {
  const recent = new WeakMap();
  return function track(graph, side, id, operation) {
    const key = JSON.stringify([side, id]);
    let failed = false;
    function failure(error, details) {
      failed = true;
      if (!shouldReportInspectionFailure(recent, graph, key, error)) return;
      writeProcessLogSafely(report, { side, moduleName: graph?.moduleName, ...details, error });
    }
    const result = operation(failure);
    if (!failed) recent.get(graph)?.delete(key);
    return result;
  };
}
