import { createObjectRef } from "../contracts/object_ref.js";
import { findExpressionNode, getExpressionSearchContribution } from "../domains/netlist/expression_objects.js";
import { writeProcessLogSafely } from "./processLog.js";

// Search uses the applied pair, never the uncommitted module picker values.
export function createWorkbenchSearchScope({ readContext, subscribe = () => {}, logProcess }) {
  let previousKey, version = 0;
  const reported = new WeakSet(), failed = new WeakSet();
  function snapshot() {
    const context = readContext();
    const key = JSON.stringify([context.active, context.document?.documentId,
      context.document?.sourceRevision, context.modules.left, context.modules.right, context.active ? null : context.singleModuleName]);
    if (key !== previousKey) { previousKey = key; version++; }
    return { ...context, version };
  }
  subscribe((next, previous) => {
    if ((!next || !previous) && (next || previous)?.sessionId?.startsWith("compare:")) version++;
    snapshot();
  });
  function scopeSearchIndex(index) {
    const context = snapshot();
    if (!context.active) {
      const graph = context.singleFullGraph || context.singleGraph;
      if (context.singleModuleName && graph?.moduleName !== context.singleModuleName) return index;
      const expressions = expressionEntries(graph, context).map(entry => ({ ...entry, expressionScope: context.version }));
      return expressions.length ? [...(index || []), ...expressions] : index;
    }
    const scoped = (index || []).flatMap(entry => ["left", "right"].filter(side => context.modules[side] === entry.moduleName).map(side => ({
      ...entry, side, searchScope: context.version, objectRef: entry.objectRef || createObjectRef({ documentId: context.document.documentId,
        unitId: entry.moduleName, kind: entry.target.kind, localId: entry.target.name })
    })));
    return [...scoped, ...["left", "right"].flatMap(side => expressionEntries(context.fullGraphs?.[side] || context.graphs?.[side], context, side))];
  }
  function expressionEntries(graph, context, side) {
    if (!graph || !context.document?.documentId || side && graph.moduleName !== context.modules[side]) return [];
    const details = { documentId: context.document.documentId, documentRevision: context.document.sourceRevision,
      moduleName: graph.moduleName, view: side ? "compare" : "single", ...(side ? { side } : {}) };
    try {
      const contribution = getExpressionSearchContribution(graph, { ...details, unitId: graph.moduleName,
        ...(side ? { side, searchScope: context.version } : {}) });
      if (contribution.partial && !reported.has(contribution)) {
        reported.add(contribution);
        for (const diagnostic of contribution.diagnostics) writeProcessLogSafely(logProcess, "warning", "graph", "Expression search is partial", { ...details, ...diagnostic });
      }
      return contribution.entries;
    } catch (error) {
      if (!failed.has(graph)) {
        failed.add(graph);
        writeProcessLogSafely(logProcess, "error", "graph", "Expression search indexing failed", {
          ...details, operation: "search.expression.index", code: "expression.search-index-failed", error });
      }
      return [];
    }
  }
  function accepts(result, context = snapshot()) {
    return Boolean(context.active && result?.searchScope === context.version &&
      ["left", "right"].includes(result.side) && context.modules[result.side] === result.moduleName &&
      result.objectRef?.documentId === context.document?.documentId &&
      result.objectRef?.unitId === result.moduleName && result.objectRef?.localId === result.target?.name &&
      (result.target?.kind !== "expression" || result.objectRef.kind === "expression" && findExpressionNode(context.fullGraphs?.[result.side] || context.graphs?.[result.side], result.objectRef)));
  }
  return Object.freeze({ snapshot, accepts, scopeSearchIndex,
    acceptsSingleExpression(result) {
      const context = snapshot(), graph = context.singleFullGraph || context.singleGraph;
      return !context.active && result?.expressionScope === context.version && result.objectRef?.documentId === context.document?.documentId &&
        result.objectRef?.kind === "expression" && result.objectRef.localId === result.target?.name &&
        result.objectRef?.unitId === graph?.moduleName && Boolean(findExpressionNode(graph, result.objectRef));
    },
    readSearchGraph(moduleName) {
      const context = snapshot();
      return context.active
        ? ["left", "right"].map((side) => context.graphs[side]).find((graph) => graph?.moduleName === moduleName)
        : context.singleGraph?.moduleName === moduleName ? context.singleGraph : null;
    }
  });
}
