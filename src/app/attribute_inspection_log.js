import { writeProcessLogSafely } from "./processLog.js";

// Each Inspector owns its own warning history. A successful query clears
// just its key. Explicit user actions can report each attempt without a key.
export function createInspectionDetailWarnings(report) {
  const failures = new WeakMap();
  return {
    recover(owner, key) {
      const seen = failures.get(owner);
      if (seen?.delete(JSON.stringify(key)) && !seen.size) failures.delete(owner);
    },
    warn(owner, key, error, details) {
      if (error?.name === "AbortError" || error?.code === "CANCELLED") return;
      if (owner && key) {
        const id = JSON.stringify(key);
        let seen = failures.get(owner);
        if (seen?.has(id)) return;
        if (!seen) failures.set(owner, seen = new Set());
        seen.add(id);
        if (seen.size > 32) seen.delete(seen.values().next().value);
      }
      writeProcessLogSafely(report, { ...details, error });
    }
  };
}

// Keep exceptions out of the inspection model. The owner calls finish only
// after validating that the query still belongs to the displayed source.
export function createAttributeInspectionLog(report) {
  const warnings = createInspectionDetailWarnings(report);
  return function beginAttributes(owner, side, details) {
    let failure;
    return {
      onAttributesFailure(error, selection, { partial = false, reason } = {}) {
        const { signalId, left, right } = selection || {};
        failure = { error, partial, reason, signalRange: signalId ? { signalId, left, right } : details.signalRange };
      },
      finish() {
        const key = [side, details.documentId, details.documentRevision, details.moduleName,
          details.occurrencePath, details.nodeId, details.netName, details.portName, details.displayObjectId];
        if (!failure) return warnings.recover(owner, key);
        warnings.warn(owner, key, failure.error, {
          operation: "netlist.inspector.attributes", side, ...details, signalRange: failure.signalRange,
          ...(failure.partial
            ? { code: "netlist.attributes-partial", partial: true, reason: failure.reason, outcome: "known attributes retained" }
            : { code: "netlist.attributes-unavailable", outcome: "attributes unavailable; other details retained" })
        });
      }
    };
  };
}
