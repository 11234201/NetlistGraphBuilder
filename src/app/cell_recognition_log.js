import { writeProcessLogSafely } from "./processLog.js";

const recognitionCodes = new Set([
  "builtin-interface-mismatch", "builtin-definition-conflict", "naming-ambiguous",
  "naming-interface-mismatch", "naming-budget-exceeded"
]);
const connectionCodes = new Set([
  "vector-width-limit", "vector-range-invalid", "connection-width-mismatch",
  "net-multiple-drivers", "net-unresolved-driver", "net-interval-multiple-drivers",
  "connection-assignment-unresolved", "connection-interval-incomplete", "interval.record-limit",
  "parameter-occurrence-unresolved", "invalid-output-connection"
]);

// Called only after a current workspace commits. Keep one bounded outcome per
// view, so redraws do not repeat warnings and superseded jobs never report here.
export function createCellRecognitionReporter() {
  const lastByView = new Map();
  return (logProcess, graph, { document, side = null, requestId, provider } = {}) => {
    const view = side ? "compare" : "single", scope = side || "single";
    const context = { view, side,
      documentId: document?.documentId, documentRevision: document?.sourceRevision,
      moduleName: graph?.moduleName, provider };
    const diagnostics = graph?.diagnostics || [];
    const cellDiagnostics = diagnostics.filter((item) => recognitionCodes.has(item.code));
    const connectionDiagnostics = diagnostics.filter((item) =>
      connectionCodes.has(item.code) || item.operation === "netlist.parameters.resolve");
    report("cell.recognize", cellDiagnostics, {
      code: cellDiagnostics.some((item) => item.code.startsWith("naming-"))
        ? "cell.naming-unverified" : "cell.interface-mismatch",
      message: `${cellDiagnostics.length} cell definition(s) could not be verified`,
      outcome: "unverified logic retained as boundary",
      sample: ({ code, instance, cellType, pin, span }) => ({ code, instance, cellType, pin, span })
    });
    report("netlist.connections.resolve", connectionDiagnostics, {
      code: "netlist.connections-partial",
      message: `${connectionDiagnostics.length} connection warning(s)`,
      outcome: "graph retained with partial connections",
      sample: ({ code, net, signal, bitIndex, rangeLeft, rangeRight, span, driverCount, reason, width, instance, parameter, pin }) =>
        ({ code, net, signal, bitIndex, rangeLeft, rangeRight, span, driverCount, reason, width, instance, parameter, pin })
    });

    function report(operation, entries, { code, message, outcome, sample }) {
      const scopeKey = `${scope}:${operation}`;
      if (!entries.length) { lastByView.delete(scopeKey); return; }
      const details = { ...context, operation, code, count: entries.length,
        diagnostics: entries.slice(0, 20).map(sample), truncated: entries.length > 20, outcome };
      const key = JSON.stringify(details);
      if (lastByView.get(scopeKey) === key) return;
      writeProcessLogSafely(logProcess, "warning", "graph", message, { ...details, requestId });
      lastByView.set(scopeKey, key);
    }
  };
}
