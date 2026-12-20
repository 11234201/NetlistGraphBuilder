import { createObjectRef } from "../contracts/object_ref.js";
import { findExpressionNode, getExpressionSearchContribution } from "../domains/netlist/expression_objects.js";
import { writeProcessLogSafely } from "./processLog.js";
import { readErrorField } from "../foundation/log_details.js";
import { getProviderModuleSource } from "../domains/netlist/provider_source_registry.js";
import { createProviderSearch } from "../application/provider_search.js";
import { wasProviderRequestReported } from "../platform/provider_client.js";

// Search uses the applied pair, never the uncommitted module picker values.
export function createWorkbenchSearchScope({ readContext, readSideIndex, subscribe = () => {}, logProcess }) {
  let previousKey, version = 0;
  const observers = new Set();
  // Only the two applied sides may retain a partition. Its entries have no
  // occurrence identity until a hit is requested by the list.
  const partitions = new Map();
  const reported = new WeakSet(), failed = new WeakSet(), documentIds = new WeakMap(), failedIndexes = new WeakMap();
  let nextDocumentId = 0;
  const documentFor = (context, side) => side ? context.documents?.[side] || context.document : context.document;
  const occurrenceFor = (context, side) => ({ rootModuleName: context.occurrences?.[side]?.rootModuleName || context.modules[side],
    occurrencePath: context.occurrences?.[side]?.occurrencePath || [] });
  function forSide(entry, side, context) {
    const document = documentFor(context, side), occurrence = occurrenceFor(context, side);
    return { ...entry, side, searchScope: context.version, documentId: document.documentId, sourceRevision: document.sourceRevision,
      rootModuleName: occurrence.rootModuleName, occurrencePath: occurrence.occurrencePath,
      objectRef: createObjectRef({ documentId: document.documentId, unitId: entry.moduleName, kind: entry.target.kind,
        localId: entry.target.name, occurrencePath: occurrence.occurrencePath,
        ...(entry.objectRef?.terminalId && { terminalId: entry.objectRef.terminalId }) }) };
  }
  function documentKey(document, explicit = false) {
    if (explicit && document && typeof document === "object" && !documentIds.has(document)) documentIds.set(document, ++nextDocumentId);
    return [document?.documentId, document?.sourceRevision, explicit && document && typeof document === "object" ? documentIds.get(document) : null];
  }
  function snapshot() {
    const context = readContext();
    const key = JSON.stringify([context.active, context.active ? ["left", "right"].map(side =>
      [documentKey(documentFor(context, side), Object.hasOwn(context.documents || {}, side)), context.modules[side], occurrenceFor(context, side)]) :
      [documentKey(context.document), context.singleModuleName, context.singleRootModuleName]]);
    if (key !== previousKey) { previousKey = key; version++; partitions.clear(); }
    return { ...context, version };
  }
  subscribe((next, previous) => {
    if ((!next || !previous) && (next || previous)?.sessionId?.startsWith("compare:")) version++;
    snapshot();
    for (const notify of observers) notify();
  });
  function scopeSearchIndex(index, options) {
    const context = snapshot();
    if (!options?.window) return readIndex(index, context, options?.bounded === true);
    const { document, singleGraph, active, modules, version } = context;
    const { left, right } = context.graphs || {};
    return {
      version,
      observe(notify) {
        observers.add(notify);
        return () => observers.delete(notify);
      },
      readIndex: () => readIndex(index, context, true),
      current() {
        const now = snapshot();
        return version === now.version && (active
          ? left === now.graphs?.left && right === now.graphs?.right
          : document === now.document && singleGraph === now.singleGraph);
      },
      reportFailure(error, details, level = "error") {
        const message = level === "warning" ? "Search results are partial" : "Could not display search results";
        writeProcessLogSafely(logProcess, level, "navigation", message, {
          documentId: document?.documentId, documentRevision: document?.sourceRevision,
          view: active ? "compare" : "single", moduleName: active ? undefined : context.singleModuleName,
          ...(active && { leftModule: modules.left, rightModule: modules.right }),
          ...details, error
        });
      }
    };
  }
  function partition(entries, context, side, document) {
    const cached = partitions.get(side);
    if (cached && cached.index === entries && cached.document === document && cached.version === context.version) {
      return cached.rows;
    }
    const rows = entries.filter(entry => entry.moduleName === context.modules[side]);
    if (Object.isFrozen(entries)) partitions.set(side, { index: entries, document, version: context.version, rows });
    return rows;
  }
  function readIndex(index, context, window = false) {
    const incomplete = [];
    const windowIndex = partitions => incomplete.length ? { partitions, incomplete } : { partitions };
    if (!context.active) {
      const source = getProviderModuleSource(context.document?.model?.modules?.[0]);
      if (source?.capabilities.includes("searchObjects")) {
        const roots = context.document.model.provider.topModules;
        const root = context.singleRootModuleName ?? context.singleModuleName;
        return { providerSearch: createProviderSearch({ source, logProcess,
          rootModuleName: roots.includes(root) ? root : roots[0],
          isCurrent: () => snapshot().version === context.version, wasReported: wasProviderRequestReported }) };
      }
      const graph = context.singleFullGraph || context.singleGraph;
      if (context.singleModuleName && graph?.moduleName !== context.singleModuleName) return index;
      const expressions = expressionEntries(graph, context, null, incomplete);
      if (!expressions.length && !(window && incomplete.length)) return index;
      const project = entry => ({ ...entry, expressionScope: context.version });
      return window ? windowIndex([{ rows: index || [] }, { rows: expressions, project }])
        : [...(index || []), ...expressions.map(project)];
    }
    const scoped = ["left", "right"].flatMap(side => {
      const document = documentFor(context, side), occurrence = occurrenceFor(context, side);
      const label = side === "left" ? "Compare A" : "Compare B";
      if (!document?.documentId) {
        incomplete.push(label + " document unavailable");
        return [];
      }
      const key = JSON.stringify([side, context.modules[side], occurrence]);
      try {
        const entries = (readSideIndex ? readSideIndex(side) : index) || [];
        if (!Array.isArray(entries)) throw new TypeError("Compare search index must be a synchronous array");
        const rows = partition(entries, context, side, document);
        const project = entry => forSide(entry, side, context);
        const scopedEntries = window ? [{ rows, side, project }] : rows.map(project);
        failedIndexes.get(document)?.delete(key);
        return scopedEntries;
      }
      catch (error) {
        incomplete.push(label + " structural index unavailable");
        if (readErrorField(error, "name") !== "AbortError" && readErrorField(error, "code") !== "CANCELLED") {
          let keys = failedIndexes.get(document); if (!keys) { keys = new Set(); failedIndexes.set(document, keys); }
          if (!keys.has(key)) {
            if (keys.size >= 32) keys.delete(keys.values().next().value); keys.add(key);
            writeProcessLogSafely(logProcess, "error", "navigation", "Compare search indexing failed", { operation: "search.compare.index",
              code: "search.compare-index-failed", documentId: document.documentId, documentRevision: document.sourceRevision,
              side, moduleName: context.modules[side], rootModuleName: occurrence.rootModuleName, occurrencePath: occurrence.occurrencePath, error });
          }
        }
        return [];
      }
    });
    // Preserve source ordering across equal labels: both structural indexes
    // precede expressions contributed by the two applied graphs.
    const expressions = ["left", "right"].flatMap(side => {
      const rows = expressionEntries(context.fullGraphs?.[side] || context.graphs?.[side], context, side, incomplete);
      if (!rows.length) return [];
      const project = entry => forSide(entry, side, context);
      return window ? [{ rows, side, project }] : rows.map(project);
    });
    return window ? windowIndex([...scoped, ...expressions]) : [...scoped, ...expressions];
  }
  function expressionEntries(graph, context, side, incomplete) {
    const document = documentFor(context, side);
    if (!graph || !document?.documentId || side && graph.moduleName !== context.modules[side]) return [];
    const details = { documentId: document.documentId, documentRevision: document.sourceRevision,
      moduleName: graph.moduleName, view: side ? "compare" : "single", ...(side ? { side } : {}) };
    const label = side ? (side === "left" ? "Compare A" : "Compare B") : graph.moduleName;
    try {
      const contribution = getExpressionSearchContribution(graph, { ...details, unitId: graph.moduleName,
        ...(side ? { side, searchScope: context.version, occurrencePath: occurrenceFor(context, side).occurrencePath } : {}) });
      failed.delete(graph);
      if (contribution.partial) {
        const budget = contribution.diagnostics.find(item => item.code === "expression.search-budget");
        incomplete.push(budget ? `${label} expression index limit reached (${budget.maximumEntries})`
          : `${label} has expressions without unique identifiers`);
      }
      if (contribution.partial && !reported.has(contribution)) {
        reported.add(contribution);
        for (const diagnostic of contribution.diagnostics) writeProcessLogSafely(logProcess, "warning", "graph", "Expression search is partial", { ...details, ...diagnostic });
      }
      return contribution.entries;
    } catch (error) {
      incomplete.push(label + " expression index unavailable");
      if (!failed.has(graph) && readErrorField(error, "name") !== "AbortError" && readErrorField(error, "code") !== "CANCELLED") {
        failed.add(graph);
        writeProcessLogSafely(logProcess, "error", "graph", "Expression search indexing failed", {
          ...details, operation: "search.expression.index", code: "expression.search-index-failed", error });
      }
      return [];
    }
  }
  function acceptsExpression(result, context, occurrence) {
    const graph = context.fullGraphs?.[result.side] || context.graphs?.[result.side];
    // A module-local graph can be reused at several occurrences. Navigation
    // looks up the unique local id, so never accept ambiguous or foreign nodes.
    const node = findExpressionNode(graph, { ...result.objectRef, occurrencePath: [] });
    return node && (!node.ref?.occurrencePath?.length ||
      JSON.stringify(node.ref.occurrencePath) === JSON.stringify(occurrence.occurrencePath));
  }
  function accepts(result, context = snapshot()) {
    if (!["left", "right"].includes(result?.side)) return false;
    const document = documentFor(context, result.side), occurrence = occurrenceFor(context, result.side);
    return Boolean(context.active && result?.searchScope === context.version &&
      context.modules[result.side] === result.moduleName && result.sourceRevision === document?.sourceRevision &&
      result.objectRef?.documentId === document?.documentId && result.documentId === document?.documentId &&
      result.objectRef?.unitId === result.moduleName && result.objectRef?.localId === result.target?.name &&
      result.objectRef.kind === result.target?.kind && result.rootModuleName === occurrence.rootModuleName &&
      JSON.stringify(result.objectRef.occurrencePath || []) === JSON.stringify(occurrence.occurrencePath) &&
      JSON.stringify(result.occurrencePath || []) === JSON.stringify(occurrence.occurrencePath) &&
      (result.target.kind !== "expression" || acceptsExpression(result, context, occurrence)));
  }
  return Object.freeze({ snapshot, accepts, scopeSearchIndex, forSide,
    acceptsSingleExpression(result) {
      const context = snapshot(), graph = context.singleFullGraph || context.singleGraph;
      return !context.active && result?.expressionScope === context.version && result.objectRef?.documentId === context.document?.documentId &&
        result.objectRef?.kind === "expression" && result.objectRef.localId === result.target?.name &&
        result.objectRef?.unitId === graph?.moduleName && Boolean(findExpressionNode(graph, result.objectRef));
    },
    readSearchGraph(moduleName, side) {
      const context = snapshot();
      if (!context.active) return context.singleGraph?.moduleName === moduleName ? context.singleGraph : null;
      if (side === "left" || side === "right") return context.graphs[side]?.moduleName === moduleName ? context.graphs[side] : undefined;
      const matches = ["left", "right"].map(value => context.graphs[value]).filter(graph => graph?.moduleName === moduleName);
      return matches.length === 1 ? matches[0] : undefined;
    }
  });
}
