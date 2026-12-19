import test from "node:test";
import assert from "node:assert/strict";
import { createModuleHierarchyController } from "../../src/ui/module_hierarchy_controller.js";
import { createCompareState, restoreCompareWorkspace, saveCompareWorkspace } from "../../src/app/appState.js";
import { preparePairCandidate, createCompareViewActions } from "../../src/app/compare_view_candidate.js";
import { mergeNetlistSources } from "../../src/domains/netlist/design_merge.js";

const scope = occurrencePath => ({ moduleName: "leaf", rootModuleName: "top", occurrencePath });
const leaf = (id, path) => ({ id, moduleName: "leaf", moduleLabel: "leaf", instanceLabel: id, rootModuleName: "top",
  canonicalOccurrencePath: path, children: [], providerChildren: {} });

function picker(compareInstances) {
  const nodes = [leaf("one", ["x/<y>"]), leaf("two", ["x", "<y>"])];
  let source = { kind: "provider-hierarchy", read: () => nodes };
  const filterInput = { value: "", addEventListener() {} };
  const container = { innerHTML: "", addEventListener() {} }, errors = [];
  const controller = createModuleHierarchyController({ container, filterInput, navigate: assert.fail,
    getHierarchy: () => source, compareInstances, reportFailure(error, context) { errors.push({ error, context }); } });
  const click = (hierarchyCompare, hierarchyNode) => controller.handleClick({
    target: { closest() { return { dataset: { hierarchyCompare, hierarchyNode } }; } }
  });
  controller.render();
  return { container, errors, nodes, click, reset() { source = { ...source }; },
    filter(value) { filterInput.value = value; controller.handleFilter(); } };
}

test("a manual instance pair retains canonical segments across filters and swaps", () => {
  const calls = [], view = picker(pair => calls.push(pair));
  view.click("left", "one");
  assert.match(view.container.innerHTML, /data-hierarchy-compare="apply" disabled/);
  view.filter("two");
  view.click("right", "two");
  assert.doesNotMatch(view.container.innerHTML, /<y>|data-hierarchy-compare="apply" disabled/);
  assert.match(view.container.innerHTML, /x\/&lt;y&gt;/);
  view.click("apply");
  view.click("left", "two");
  view.click("apply");
  const a = scope(["x/<y>"]), b = scope(["x", "<y>"]);
  assert.deepEqual(calls, [{ left: a, right: b }, { left: b, right: a }]);
  view.reset();
  view.click("apply");
  assert.equal(calls.length, 2);
  assert.match(view.container.innerHTML, /data-hierarchy-compare="apply" disabled/);
  assert.deepEqual(view.errors, []);
});

test("hierarchy choices escape both button attributes and the instance toolbar without altering identities", () => {
  const calls = [], view = picker(pair => calls.push(pair));
  const raw = '\\a/b<c>&"d';
  const escaped = '\\a/b&lt;c&gt;&amp;&quot;d';
  Object.assign(view.nodes[0], { id: raw, instanceLabel: raw, moduleLabel: raw, moduleName: raw,
    rootModuleName: raw, canonicalOccurrencePath: [raw] });
  view.click("left", raw);
  view.click("right", "two");
  const html = view.container.innerHTML;
  assert.ok(html.includes('data-hierarchy-node="' + escaped + '"'));
  assert.ok(html.includes('data-module-hierarchy-name="' + escaped + '"'));
  assert.ok(html.includes("<b>A</b> " + escaped + " / " + escaped));
  assert.ok(!html.includes("<c>"));
  view.click("apply");
  assert.deepEqual(calls[0].left, { moduleName: raw, rootModuleName: raw, occurrencePath: [raw] });
});

test("a delayed instance comparison cannot report after another pair takes ownership", async () => {
  let reject;
  const view = picker(() => new Promise((_, fail) => { reject = fail; }));
  view.click("left", "one"); view.click("right", "two"); view.click("apply");
  const stale = reject;
  view.click("left", "two"); view.click("apply");
  stale(new Error("old pair"));
  reject(Object.assign(new Error("cancelled"), { name: "AbortError" }));
  await Promise.resolve();
  assert.deepEqual(view.errors, []);
});

test("reopening bare definitions never restores a live pair's scope, camera or STA overlay", () => {
  const compare = createCompareState(), manual = { records: [] };
  const state = { compare, document: { model: { provider: { designId: "chip" } } }, compareWorkspaces: new Map() };
  compare.leftModuleName = "leaf"; compare.rightModuleName = "peer";
  compare.transforms.left.x = 8;
  saveCompareWorkspace(state);
  compare.occurrenceContexts = { left: scope(["A_to_B"]), right: scope(["B_to_A"]) };
  compare.transforms.left.x = 90;
  compare.sideTiming = { left: { providerBinding: {} }, right: manual };
  compare.sideTimingLabels = { left: "old STA", right: "user report" };
  saveCompareWorkspace(state);
  const candidate = preparePairCandidate(state, { name: "leaf" }, { name: "peer" },
    { createCompareState, restoreCompareWorkspace });
  assert.deepEqual(candidate.compare.sideTiming, { left: null, right: manual });
  assert.deepEqual(candidate.compare.occurrenceContexts, { left: null, right: null });
  assert.equal(candidate.viewportData.left.transform.x, 8);
  assert.equal(compare.transforms.left.x, 90);
  assert.equal(restoreCompareWorkspace(state, "leaf", "peer"), true);
  assert.deepEqual(compare.sideTimingLabels, { left: null, right: "user report" });
  assert.deepEqual(compare.occurrenceContexts, { left: null, right: null });
  assert.equal(compare.transforms.left.x, 8);
});

test("two different lazy stubs for the same bare definition require explicit occurrences", () => {
  let status;
  const actions = createCompareViewActions({ readCompareSource: () => ({ modules: [{ name: "leaf" }] }),
    elements: { leftModuleSelect: { value: "leaf" }, rightModuleSelect: { value: "leaf" } },
    setStatus: value => { status = value; }, renderCompareGraphs: assert.fail });
  actions.applyCompareSelectionImpl();
  assert.match(status, /different modules/);
});

test("different source files with the same original definition still form a valid Compare pair", () => {
  const { modules } = mergeNetlistSources(["before.v", "after.v"].map(name =>
    ({ name, text: "module leaf(input a, output b); assign b = a; endmodule" }))).model;
  const actions = createCompareViewActions({ readCompareSource: () => ({ modules }),
    elements: { leftModuleSelect: { value: modules[0].name }, rightModuleSelect: { value: modules[1].name } },
    setStatus: assert.fail, commitSelection: (left, right) => [left.name, right.name] });
  assert.deepEqual(actions.applyCompareSelectionImpl({ deferRender: true }), ["leaf [before.v]", "leaf [after.v]"]);
});

test("stale directory rows and rejected comparisons report once on the current document only", async () => {
  const failure = new Error("Cannot compare");
  const view = picker(async () => { throw failure; });
  view.click("left", "one");
  view.click("right", "two");
  view.click("apply");
  await Promise.resolve();
  assert.equal(view.errors[0].error, failure);
  assert.equal(view.errors[0].context.operation, "navigation.hierarchy.compare");
  assert.equal(view.errors[0].context.retainedPreviousView, true);
  view.click("apply");
  view.nodes.pop();
  view.click("apply");
  assert.equal(view.errors[1].context.code, "hierarchy.stale-instance");
  view.reset();
  await Promise.resolve();
  assert.equal(view.errors.length, 2);
});

test("a new instance pair drops old live timing and focus, retaining explicit side reports without mutating Single", () => {
  const compare = createCompareState(), manual = { records: [] }, live = { providerBinding: {} };
  compare.leftModuleName = compare.rightModuleName = "leaf";
  compare.sideTiming = { left: live, right: manual };
  compare.focusedRootNodeIds.left = ["cell:old"];
  const state = { compare, timing: live, compareWorkspaces: new Map() };
  saveCompareWorkspace(state);
  const pair = { left: scope(["east"]), right: scope(["west"]) }, module = { name: "leaf" };
  const candidate = preparePairCandidate(state, module, module, {
    createCompareState, restoreCompareWorkspace: assert.fail, occurrencePair: pair
  }).compare;
  assert.equal(candidate.timing, null);
  assert.equal(candidate.sideTiming.left, null);
  assert.equal(candidate.sideTiming.right, manual);
  assert.deepEqual(candidate.focusedRootNodeIds.left, []);
  pair.left.occurrencePath.push("changed");
  assert.deepEqual(candidate.occurrenceContexts.left.occurrencePath, ["east"]);
  assert.equal(state.timing, live);
  assert.equal(compare.sideTiming.left, live);
  assert.deepEqual(compare.focusedRootNodeIds.left, ["cell:old"]);
  assert.equal(restoreCompareWorkspace(state, "leaf", "leaf", undefined, candidate.occurrenceContexts), false);
  assert.deepEqual(compare.occurrenceContexts, candidate.occurrenceContexts);
  assert.deepEqual(compare.focusedRootNodeIds.left, []);
  assert.equal(compare.sideTiming.left, null);
  assert.equal(compare.sideTiming.right, manual);
  const actions = createCompareViewActions({ readCompare: () => compare });
  assert.throws(() => actions.applyCompareSelectionImpl({ occurrencePair: { left: scope(["x"]), right: scope(["x"]) } }),
    { code: "hierarchy.invalid-pair" });
});
