import assert from "node:assert/strict";
import test from "node:test";
import { isExpressionNode, expressionObjectId, expressionNodeToObjectRef, findExpressionNode,
  getExpressionSearchContribution, EXPRESSION_SEARCH_POLICY } from "../../src/domains/netlist/expression_objects.js";
import { designSearchWindow, searchDesignIndex } from "../../src/search/designSearch.js";
import { createWorkbenchSearchScope } from "../../src/app/workbench_search_scope.js";

const context = { documentId: "d", unitId: "t" };
const expression = (identity, source = {}, path) => ({ id: `cell:${identity}`, kind: "cell", label: "shown expression",
  ref: { instance: identity, ...(path ? { occurrencePath: path } : {}) }, operatorInfo: { origin: "expression", family: "ADD", symbol: "+",
    source: { structuralId: `source:${identity}`, target: "y", text: "a + b", syntaxPath: "rhs", span: { line: 2, column: 8 }, ...source } } });
const graphFor = nodes => ({ moduleName: "t", nodes, edges: [] });

test("expression references preserve stable structural identity while analysis vertices remain cells", () => {
  const node = expression("@expression/node/site/rhs"), before = JSON.stringify(node);
  const ref = expressionNodeToObjectRef(node, context);
  assert.equal(ref.kind, "expression");
  assert.equal(ref.localId, node.ref.instance);
  assert.equal(node.kind, "cell");
  assert.equal(expressionObjectId({ ...node, label: "changed label" }), ref.localId);
  assert.deepEqual(expressionNodeToObjectRef(expression(node.ref.instance, { text: "different formatting", span: { line: 30, column: 1 } }), context), ref);
  assert.equal(expressionNodeToObjectRef({ ...node, operatorInfo: { origin: "explicit-cell" } }, context), null);
  assert.equal(expressionNodeToObjectRef(node), null);
  assert.equal(JSON.stringify(node), before);
  const fallback = expression("ignored"); delete fallback.ref.instance;
  assert.equal(expressionObjectId(fallback), "source:ignored");
});

test("exact expression lookup validates origin, scope and occurrence and rejects ambiguity", () => {
  const left = expression("same", {}, ["left"]), right = expression("same", {}, ["right"]);
  const graph = { ...graphFor([left, right, { kind: "cell", ref: { instance: "ordinary" } }]), documentId: "d" };
  assert.equal(findExpressionNode(graph, expressionNodeToObjectRef(left, context)), left);
  assert.equal(findExpressionNode(graph, expressionNodeToObjectRef(right, context)), right);
  assert.equal(findExpressionNode(graph, "same"), null);
  assert.equal(findExpressionNode(graph, { ...expressionNodeToObjectRef(left, context), unitId: "other" }), null);
  assert.equal(findExpressionNode(graph, { ...expressionNodeToObjectRef(left, context), documentId: "other" }), null);
  assert.equal(findExpressionNode(graph, { ...expressionNodeToObjectRef(left, context), occurrencePath: "left" }), null);
  assert.equal(findExpressionNode(graph, { kind: "cell", localId: "same" }), null);
  assert.equal(findExpressionNode(graph, "ordinary"), null);
  assert.equal(isExpressionNode(left), true);
});

test("active graph search contributions are pure, frozen and compatible with shared ranking", () => {
  const graph = graphFor([expression("plus"), expression("nested", { target: "result[3]", text: "a & b" })]);
  const before = JSON.stringify(graph), scoped = { ...context, side: "right", searchScope: 4, documentRevision: 7 };
  const result = getExpressionSearchContribution(graph, scoped);
  assert.equal(result.partial, false);
  assert.equal(result.entries.length, 2);
  assert.equal(result.entries[0].kind, "expression");
  assert.equal(result.entries[0].target.kind, "expression");
  assert.equal(result.entries[0].side, "right");
  assert.equal(result.entries[0].searchScope, 4);
  assert.deepEqual(searchDesignIndex(result.entries, "a & b").map(entry => entry.objectRef.localId), ["nested"]);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.entries) && Object.isFrozen(result.entries[0].objectRef));
  assert.equal(JSON.stringify(graph), before);
  assert.doesNotThrow(() => JSON.stringify(result));
  assert.equal(getExpressionSearchContribution(graph, scoped), result);
});

test("array replacement and growth rebuild cached contributions without changing previous entries", () => {
  const graph = graphFor([expression("one")]), one = getExpressionSearchContribution(graph, context);
  graph.nodes = [expression("two")];
  const two = getExpressionSearchContribution(graph, context);
  assert.notEqual(two, one);
  assert.equal(one.entries[0].objectRef.localId, "one");
  assert.equal(two.entries[0].objectRef.localId, "two");
  graph.nodes.push(expression("three"));
  assert.equal(getExpressionSearchContribution(graph, context).entries.length, 2);
  assert.notEqual(getExpressionSearchContribution(graph, { ...context, side: "left" }), getExpressionSearchContribution(graph, { ...context, side: "right" }));
  assert.deepEqual(getExpressionSearchContribution(graph, { ...context, unitId: "other" }).entries, []);
});

test("bounded contributions are deterministic and disclose source identity and capacity failures", () => {
  const nodes = [expression("z"), expression("a"), expression("m")];
  const left = getExpressionSearchContribution(graphFor(nodes), context, { maximumEntries: 1 });
  const right = getExpressionSearchContribution(graphFor([...nodes].reverse()), context, { maximumEntries: 1 });
  assert.deepEqual(left, right);
  assert.equal(left.entries[0].objectRef.localId, "a");
  assert.equal(left.partial, true);
  assert.equal(left.diagnostics[0].operation, "search.expression.index");
  assert.equal(left.diagnostics[0].code, "expression.search-budget");
  const missing = expression("missing"); delete missing.ref.instance; delete missing.operatorInfo.source.structuralId;
  const duplicate = getExpressionSearchContribution(graphFor([expression("same"), expression("same"), missing]), context);
  assert.equal(duplicate.partial, true);
  assert.deepEqual(duplicate.entries, []);
  assert.deepEqual(duplicate.diagnostics.map(item => item.code).sort(), ["expression.identity-ambiguous", "expression.identity-unavailable"]);
});

test("search text has a fixed budget and source occurrence never leaks between active contexts", () => {
  const graph = graphFor([expression("left", { text: "x".repeat(5000) }, ["u"]), expression("right", {}, ["v"])]);
  const result = getExpressionSearchContribution(graph, { ...context, occurrencePath: ["u"] }, { maximumIndexedText: 30 });
  assert.equal(result.entries.length, 1);
  assert.ok(result.entries[0].normalizedDetail.length <= 30);
  assert.deepEqual(result.entries[0].objectRef.occurrencePath, ["u"]);
  assert.equal(getExpressionSearchContribution(graph, { ...context, occurrencePath: ["v"] }).entries[0].objectRef.localId, "right");
});

test("an input beyond the expression source cap is rejected as a whole without selecting an arbitrary prefix", () => {
  const nodes = Array.from({ length: EXPRESSION_SEARCH_POLICY.maximumEntries + 1 }, (_, index) => expression(String(index)));
  const graph = graphFor(nodes);
  const result = getExpressionSearchContribution(graph, context);
  assert.equal(result.partial, true);
  assert.deepEqual(result.entries, []);
  assert.equal(result.diagnostics[0].code, "expression.search-budget");
  const logs = [];
  const scope = createWorkbenchSearchScope({
    readContext: () => ({ active: false, document: context, singleModuleName: "t", singleGraph: graph }),
    logProcess: (...args) => logs.push(args)
  });
  const popup = scope.scopeSearchIndex([], { window: true });
  for (const query of ["ADD", "unknown"]) {
    const window = designSearchWindow(popup.readIndex(), query);
    assert.equal(window.length, 0);
    assert.equal(window.partial, true);
    assert.match(window.status, /expression index limit reached \(20000\)/);
  }
  assert.equal(logs.length, 1);
  assert.equal(logs[0][3].code, "expression.search-budget");
});
