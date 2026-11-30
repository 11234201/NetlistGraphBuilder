import { writeProcessLogSafely } from "./processLog.js";

// Called only after a current workspace commits. Keep one bounded outcome per
// view, so redraws do not repeat warnings and superseded jobs never report here.
export function createCellRecognitionReporter() {
  const lastByView = new Map();
  return (logProcess, graph, { document, side = null, requestId, provider } = {}) => {
    const view = side ? "compare" : "single", scope = side || "single";
    const diagnostics = (graph?.diagnostics || []).filter((item) =>
      ["builtin-interface-mismatch", "builtin-definition-conflict"].includes(item.code));
    if (!diagnostics.length) { lastByView.delete(scope); return; }
    const details = { operation: "cell.recognize", code: "cell.interface-mismatch", view, side,
      documentId: document?.documentId, documentRevision: document?.sourceRevision,
      moduleName: graph.moduleName, provider, count: diagnostics.length,
      diagnostics: diagnostics.slice(0, 20).map(({ code, instance, cellType, pin, span }) => ({ code, instance, cellType, pin, span })),
      truncated: diagnostics.length > 20, outcome: "unverified logic retained as boundary" };
    const key = JSON.stringify(details);
    if (lastByView.get(scope) === key) return;
    writeProcessLogSafely(logProcess, "warning", "graph", `${diagnostics.length} cell interface(s) could not be verified`,
      { ...details, requestId });
    lastByView.set(scope, key);
  };
}
