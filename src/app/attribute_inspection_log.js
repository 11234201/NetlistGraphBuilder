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

// Collection limits go to the workspace log. Wiring can reach a separate
// limit when a query expands it after the workspace was built.
export function createIntervalQueryReporter(report) {
  const warnings = createInspectionDetailWarnings(report);
  return (owner, side, inspection, context) => {
    const recordBudget = inspection?.recordBudget;
    const key = [side, context.documentId, context.documentRevision, context.moduleName, context.occurrencePath,
      context.nodeId, context.netName, context.displayObjectId, context.signalRange];
    // Local Provider snapshots are built for the selection, without a commit.
    if (!recordBudget || (recordBudget.stage === "collection" && !context.providerSnapshot)) return warnings.recover(owner, key);
    warnings.warn(owner, key, undefined, { operation: "netlist.signal-query", code: "interval.record-limit",
      partial: true, recordBudget, outcome: "known connections retained, interval coverage incomplete", side, ...context });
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
