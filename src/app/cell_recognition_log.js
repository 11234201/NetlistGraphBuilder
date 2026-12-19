import { writeProcessLogSafely } from "./processLog.js";
import { collectionRecordBudget } from "../netlist/connection_record_budget.js";

const recognitionCodes = new Set([
  "builtin-interface-mismatch", "builtin-definition-conflict", "naming-ambiguous",
  "naming-interface-mismatch", "naming-budget-exceeded", "vector-interface-mismatch", "width-unknown",
  "operator-interface-unverified", "operator-profile-invalid", "operator-profile-budget",
  "operator-family-ambiguous", "operator-family-unknown"
]);
const connectionCodes = new Set([
  "vector-width-limit", "vector-range-invalid", "connection-width-mismatch",
  "net-multiple-drivers", "net-unresolved-driver", "net-interval-multiple-drivers", "alias-cycle",
  "connection-assignment-unresolved", "connection-interval-incomplete", "interval.record-limit",
  "parameter-occurrence-unresolved", "invalid-output-connection", "unsupported-declaration"
]);
const expressionOperations = new Set(["netlist.expressions.resolve", "netlist.expression.analyze"]);

// Called only after a current workspace commits. Keep one bounded outcome per
// view, so redraws do not repeat warnings and superseded jobs never report here.
export function createCellRecognitionReporter() {
  const lastByView = new Map();
  return (logProcess, graph, { document, side = null, requestId, provider, displayGraph } = {}) => {
    const view = side ? "compare" : "single", scope = side || "single";
    const context = { view, side,
      documentId: document?.documentId, documentRevision: document?.sourceRevision,
      moduleName: graph?.moduleName, provider };
    const diagnostics = graph?.diagnostics || [];
    const cellDiagnostics = diagnostics.filter((item) => recognitionCodes.has(item.code));
    const connectionDiagnostics = diagnostics.filter((item) => !expressionOperations.has(item.operation) &&
      (connectionCodes.has(item.code) || item.operation === "netlist.parameters.resolve" || item.operation === "netlist.compact-display"));
    const expressionDiagnostics = diagnostics.filter((item) => expressionOperations.has(item.operation));
    const alwaysDiagnostics = diagnostics.filter((item) => item.operation === "netlist.always.resolve");
    const recordBudget = collectionRecordBudget(graph?.signalConnections)
      ?? connectionDiagnostics.find(item => item.code === "interval.record-limit")?.recordBudget;
    const bitBudget = graph?.connectionDetailBudget;
    const compactDisplayBudget = graph?.compactDisplayBudget;
    const compactOnly = bitBudget && !bitBudget.unresolvedBoundaries && !recordBudget && !compactDisplayBudget &&
      connectionDiagnostics.every(item => item.reason === "bit-detail-budget");
    report("cell.recognize", cellDiagnostics, {
      code: cellDiagnostics.some((item) => item.code.startsWith("naming-"))
        ? "cell.naming-unverified" : "cell.interface-mismatch",
      message: `${cellDiagnostics.length} cell definition(s) could not be verified`,
      outcome: "unverified logic retained as boundary",
      sample: ({ code, reason, instance, cellType, pin, span, expected, actual }) => ({ code, reason, instance, cellType, pin, span, expected, actual })
    });
    report("netlist.connections.resolve", connectionDiagnostics, {
      code: compactOnly ? "netlist.connections-compact" : "netlist.connections-partial",
      retainSample: item => item.moduleInput,
      message: recordBudget ? "Interval record limit reached. Connection coverage is incomplete."
        : compactOnly ? "Bit detail limit reached. Compact connections retained."
        : `${connectionDiagnostics.length} connection warning(s)`,
      outcome: compactOnly ? "compact representation retained" : "graph retained with partial connections",
      budgets: { ...(recordBudget && { recordBudget }), ...(bitBudget && { bitBudget }),
        ...(compactDisplayBudget && { compactDisplayBudget }) },
      sample: ({ code, net, signal, bitIndex, rangeLeft, rangeRight, span, driverCount, reason, width, instance, parameter, pin,
        moduleInput, cycleCount, cycleNodes }) =>
        ({ code, net, signal, bitIndex, rangeLeft, rangeRight, span, driverCount, reason, width, instance, parameter, pin,
          ...(moduleInput && { moduleInput }),
          ...(cycleCount && { cycleCount, cycleNodes }) })
    });
    const focused = displayGraph?.diagnostics?.find(item => item.code === "netlist.focused.seed-budget");
    report("netlist.focused", focused ? [focused] : [], {
      code: "netlist.focused.seed-budget", message: focused?.message,
      outcome: "focused view retained with selected roots",
      sample: ({ code, omittedNetEndpoints, visibleNodes }) => ({ code, omittedNetEndpoints, visibleNodes })
    });
    const projectionDiagnostics = (displayGraph?.diagnostics || []).filter(item => item.operation === "netlist.bus-projection");
    report("netlist.bus-projection", projectionDiagnostics, {
      code: "netlist.bus-projection-partial",
      message: `${projectionDiagnostics.length} bus display warning(s)`,
      outcome: "bus display detail partially omitted",
      budgets: displayGraph?.busProjection?.detailBudget ? { projectionBudget: displayGraph.busProjection.detailBudget } : {},
      sample: ({ code, reason, maximumMaterializedBits, omittedSplitAdapters, omittedOverlapClusters, unresolvedOverlapClusters,
        maximumLabelBits, skippedLabelChecks }) =>
        ({ code, reason, maximumMaterializedBits, omittedSplitAdapters, omittedOverlapClusters, unresolvedOverlapClusters,
          maximumLabelBits, skippedLabelChecks })
    });
    report("netlist.expressions.resolve", expressionDiagnostics, {
      code: "netlist.expressions-partial",
      message: `${expressionDiagnostics.length} expression warning(s)`,
      outcome: "graph retained with unresolved expression boundary",
      sample: ({ code, reason, instance, pin, span }) => ({ code, reason, instance, pin, span })
    });
    report("netlist.always.resolve", alwaysDiagnostics, {
      code: "netlist.always-partial",
      message: `${alwaysDiagnostics.length} RTL process warning(s)`,
      outcome: "unsupported RTL retained as diagnostic boundary",
      maximumSamples: 10,
      sample: ({ code, reason, target, keyword, span, severity, partial, groupId, ownerSpan, rolledBack }) =>
        ({ code, reason, target, keyword, span, severity, partial, groupId, ownerSpan, rolledBack })
    });

    function report(operation, entries, { code, message, outcome, sample, maximumSamples = 20, retainSample, budgets }) {
      const scopeKey = `${scope}:${operation}`;
      if (!entries.length && !(budgets?.recordBudget || budgets?.bitBudget || budgets?.compactDisplayBudget)) {
        lastByView.delete(scopeKey);
        return;
      }
      const examples = entries.slice(0, maximumSamples);
      // Unconnected high bits can exhaust the sample before the connected slice.
      if (retainSample && entries.length > maximumSamples && !examples.some(retainSample)) {
        const retained = entries.find(retainSample);
        if (retained) examples[examples.length - 1] = retained;
      }
      const details = { operation, code, ...budgets, count: entries.length,
        truncated: entries.length > maximumSamples, outcome,
        ...(retainSample && examples.some(retainSample) && { hasModuleInput: true }),
        ...context, diagnostics: examples.map(sample) };
      const key = JSON.stringify(details);
      if (lastByView.get(scopeKey) === key) return;
      writeProcessLogSafely(logProcess, "warning", "graph", message, { requestId, ...details });
      lastByView.set(scopeKey, key);
    }
  };
}
