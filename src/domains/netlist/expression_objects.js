import { createObjectRef, objectRefKey } from "../../contracts/object_ref.js";

export const EXPRESSION_SEARCH_POLICY = Object.freeze({ maximumEntries: 20000, maximumIndexedText: 2000, maximumCachedContexts: 4 });
const indexes = new WeakMap();

export function isExpressionNode(node) {
  return node?.kind === "cell" && node.operatorInfo?.origin === "expression";
}

export function expressionObjectId(node) {
  if (!isExpressionNode(node)) return null;
  return nonempty(node.ref?.instance) || nonempty(node.operatorInfo.source?.structuralId);
}

export function expressionNodeToObjectRef(node, context = {}) {
  const localId = expressionObjectId(node);
  if (!localId || !nonempty(context.documentId) || !nonempty(context.unitId)) return null;
  return createObjectRef({ documentId: context.documentId, unitId: context.unitId, kind: "expression", localId,
    occurrencePath: node.ref?.occurrencePath || context.occurrencePath });
}

// Lookup returns the actual cell vertex used by graph/path/Timing analysis.
// Identity is derived from source structure, never the displayed expression.
export function findExpressionNode(graph, reference) {
  const localId = typeof reference === "string" ? reference : reference?.kind === "expression" ? reference.localId : null;
  if (!localId || !graph || reference?.unitId && graph.moduleName && reference.unitId !== graph.moduleName ||
      reference?.documentId && graph.documentId && reference.documentId !== graph.documentId) return null;
  const path = typeof reference === "object" ? reference.occurrencePath : null;
  let result = null;
  for (const node of graph.nodes || []) {
    if (expressionObjectId(node) !== localId || !sameOccurrence(node.ref?.occurrencePath, path)) continue;
    if (result) return null;
    result = node;
  }
  return result;
}

// Called only for an already computed active workspace graph. It neither
// constructs another graph nor changes source/Session data. The frozen result
// can be reused by Single and Compare Search until their source arrays change.
export function getExpressionSearchContribution(graph, context = {}, options = {}) {
  if (!graph || !nonempty(context.documentId) || !nonempty(context.unitId || graph.moduleName)) return emptyContribution;
  if (context.unitId && graph.moduleName && context.unitId !== graph.moduleName ||
      graph.documentId && context.documentId !== graph.documentId) return emptyContribution;
  const maximumEntries = boundedLimit(options.maximumEntries, EXPRESSION_SEARCH_POLICY.maximumEntries);
  const maximumIndexedText = boundedLimit(options.maximumIndexedText, EXPRESSION_SEARCH_POLICY.maximumIndexedText);
  const key = JSON.stringify([context.documentId, context.unitId || graph.moduleName, context.documentRevision,
    context.occurrencePath || [], context.side, context.searchScope, maximumEntries, maximumIndexedText]);
  let cached = indexes.get(graph);
  if (!cached || cached.nodes !== graph.nodes || cached.length !== graph.nodes?.length) {
    cached = { nodes: graph.nodes, length: graph.nodes?.length, contexts: new Map() };
    indexes.set(graph, cached);
  }
  if (cached.contexts.has(key)) return cached.contexts.get(key);
  const entries = [], diagnostics = [], candidates = [], counts = new Map();
  let partial = false;
  for (const node of graph.nodes || []) {
    if (!isExpressionNode(node)) continue;
    if (context.occurrencePath?.length && node.ref?.occurrencePath && !sameOccurrence(node.ref.occurrencePath, context.occurrencePath)) continue;
    if (candidates.length >= EXPRESSION_SEARCH_POLICY.maximumEntries) {
      partial = true;
      diagnostics.push(Object.freeze({ operation: "search.expression.index", code: "expression.search-budget",
        severity: "warning", partial: true, maximumEntries: EXPRESSION_SEARCH_POLICY.maximumEntries, moduleName: context.unitId || graph.moduleName }));
      candidates.length = 0;
      break;
    }
    const objectRef = expressionNodeToObjectRef(node, { ...context, unitId: context.unitId || graph.moduleName });
    if (!objectRef) {
      partial = true;
      if (!diagnostics.some(item => item.code === "expression.identity-unavailable")) diagnostics.push(Object.freeze({
        operation: "search.expression.index", code: "expression.identity-unavailable", severity: "warning", partial: true,
        moduleName: context.unitId || graph.moduleName }));
      continue;
    }
    const id = objectRefKey(objectRef);
    counts.set(id, (counts.get(id) || 0) + 1);
    candidates.push({ node, objectRef, id });
  }
  candidates.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  for (const { node, objectRef, id } of candidates) {
    if (counts.get(id) > 1) {
      partial = true;
      if (!diagnostics.some(item => item.code === "expression.identity-ambiguous")) diagnostics.push(Object.freeze({
        operation: "search.expression.index", code: "expression.identity-ambiguous", severity: "warning", partial: true,
        moduleName: context.unitId || graph.moduleName }));
      continue;
    }
    if (entries.length >= maximumEntries) {
      partial = true;
      diagnostics.push(Object.freeze({ operation: "search.expression.index", code: "expression.search-budget",
        severity: "warning", partial: true, maximumEntries, moduleName: context.unitId || graph.moduleName }));
      break;
    }
    const source = node.operatorInfo.source || {}, moduleName = context.unitId || graph.moduleName;
    const owner = boundedText(source.target || node.label || objectRef.localId, maximumIndexedText);
    const label = `${owner} · ${boundedText(node.operatorInfo.symbol || node.operatorInfo.family || "expression", maximumIndexedText)}`;
    const detail = boundedText([source.text, node.operatorInfo.family, source.syntaxPath, objectRef.localId].filter(Boolean).join(" · "), maximumIndexedText);
    const entry = { id: `expression:${context.side ? `${context.side}:` : ""}${id}`, kind: "expression", moduleName, label, detail,
      target: Object.freeze({ kind: "expression", name: objectRef.localId }), objectRef,
      normalizedLabel: normalize(label), normalizedDetail: normalize(detail), normalizedModule: normalize(moduleName),
      normalizedExpression: normalize(boundedText(source.text, maximumIndexedText)).replace(/\s+/g, ""),
      sourceTarget: typeof source.target === "string" ? source.target : null,
      ...(context.side ? { side: context.side } : {}), ...(context.searchScope === undefined ? {} : { searchScope: context.searchScope }),
      ...(source.span ? { sourceSpan: Object.freeze({ ...source.span }) } : {}) };
    entries.push(Object.freeze(entry));
  }
  const contribution = Object.freeze({ entries: Object.freeze(entries), partial, diagnostics: Object.freeze(diagnostics) });
  if (cached.contexts.size >= EXPRESSION_SEARCH_POLICY.maximumCachedContexts) cached.contexts.delete(cached.contexts.keys().next().value);
  cached.contexts.set(key, contribution);
  return contribution;
}

const emptyContribution = Object.freeze({ entries: Object.freeze([]), partial: false, diagnostics: Object.freeze([]) });
const nonempty = value => typeof value === "string" && value.length ? value : null;
const normalize = value => String(value || "").replaceAll("\\", "").trim().toLocaleLowerCase();
const boundedText = (value, limit) => String(value ?? "").slice(0, limit);
function boundedLimit(value, maximum) {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, maximum) : maximum;
}
function sameOccurrence(nodePath, referencePath) {
  if (referencePath != null && !Array.isArray(referencePath)) return false;
  return !referencePath?.length || Array.isArray(nodePath) && nodePath.length === referencePath.length &&
    nodePath.every((segment, index) => segment === referencePath[index]);
}
