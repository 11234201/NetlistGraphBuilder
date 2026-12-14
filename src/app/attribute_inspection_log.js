import { writeProcessLogSafely } from "./processLog.js";

// Keep exceptions out of the inspection model. The owner calls finish only
// after validating that the query still belongs to the displayed source.
export function createAttributeInspectionLog(report) {
  const failures = new WeakMap();
  return function beginAttributes(owner, side, details) {
    let failed = false, fault, signalRange = details.signalRange;
    return {
      onAttributesFailure(error, selection) {
        failed = true;
        fault = error;
        if (selection?.signalId) {
          const { signalId, left, right } = selection;
          signalRange = { signalId, left, right };
        }
      },
      finish() {
        let seen = failures.get(owner);
        if (!failed && !seen?.size) return;
        if (fault?.name === "AbortError" || fault?.code === "CANCELLED") return;
        const key = JSON.stringify([side, details.documentId, details.documentRevision, details.moduleName,
          details.occurrencePath, details.nodeId, details.netName, details.portName, details.displayObjectId]);
        if (!failed) {
          seen.delete(key);
          return;
        }
        if (seen?.has(key)) return;
        if (owner) {
          if (!seen) failures.set(owner, seen = new Set());
          seen.add(key);
          if (seen.size > 32) seen.delete(seen.values().next().value);
        }
        writeProcessLogSafely(report, {
          operation: "netlist.inspector.attributes", code: "netlist.attributes-unavailable",
          side, ...details, signalRange, error: fault, outcome: "attributes unavailable; other details retained"
        });
      }
    };
  };
}
