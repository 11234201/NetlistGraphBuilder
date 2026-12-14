import assert from "node:assert/strict";
import test from "node:test";
import { createAttributeInspectionLog } from "../../src/app/attribute_inspection_log.js";
import { readModuleAttributePanel, renderInspectorStats } from "../../src/app/inspector_summary.js";
import { openInspectionPage } from "../../src/ui/inspection_paging.js";

const annotation = value => ({ category: "attr", key: "version", value });
const source = value => ({
  sourceIdentity: { fingerprint: "source-1" },
  document: { documentId: "netlist", sourceRevision: 7 },
  scope: { rootModuleName: "top", occurrencePath: ["u0"] },
  modules: [{ name: "child", displayName: "Child", attributes: [annotation(value)] }]
});

test("Navigator module pages survive display changes and reset on canonical identity changes", () => {
  const initial = source("selected");
  const state = { compare: { active: false }, currentModule: initial.modules[0] };
  const read = (input = initial) => readModuleAttributePanel(state, {
    readCompareSource(side) { assert.equal(side, null); return input; },
    beginAttributes: createAttributeInspectionLog()
  });
  const { identities, options } = read();
  assert.equal(typeof identities.single, "string");
  assert.equal(options.currentModule.attributes[0].value, "selected");
  state.currentModule = { ...state.currentModule, displayName: "Renamed" };
  assert.equal(read(structuredClone(initial)).identities.single, identities.single);
  for (const change of [
    input => { input.sourceIdentity.fingerprint = "source-2"; },
    input => { input.document.documentId = "other"; },
    input => { input.document.sourceRevision++; },
    input => { input.scope.rootModuleName = "another"; },
    input => { input.scope.occurrencePath = ["u1"]; }
  ]) {
    const changed = structuredClone(initial);
    change(changed);
    assert.notEqual(read(changed).identities.single, identities.single);
  }
  state.currentModule = { ...state.currentModule, name: "another" };
  assert.notEqual(read().identities.single, identities.single);
  state.currentModule = null;
  assert.deepEqual(read().identities, {});
});

test("Navigator Compare keys isolate a changed side, missing modules and source validation failures", () => {
  const left = source("A"), right = source("B");
  const state = { currentModule: source("Single").modules[0],
    compare: { active: true, leftModuleName: "child", rightModuleName: "child",
      fullGraphs: { right: { moduleName: "child", moduleAttributes: [annotation("B graph")] } } } };
  const logs = [], error = new Error("expired provider snapshot");
  const beginAttributes = createAttributeInspectionLog(details => logs.push(details));
  let expired = false;
  const read = () => readModuleAttributePanel(state, { beginAttributes,
    readCompareSource(side) {
      if (side === "left") return left;
      if (expired) throw error;
      return right;
    } });
  const first = read();
  assert.equal(first.options.leftModule.attributes[0].value, "A");
  assert.equal(first.options.rightModule.attributes[0].value, "B");
  assert.notEqual(first.identities.left, first.identities.right);
  right.document.sourceRevision++;
  const updated = read();
  assert.equal(updated.identities.left, first.identities.left);
  assert.notEqual(updated.identities.right, first.identities.right);
  delete right.modules;
  delete right.scope;
  assert.equal(read().options.rightModule.attributes[0].value, "B graph");
  state.compare.rightModuleName = "another";
  assert.deepEqual(read().options.rightModule.attributes, [], "a graph for the previous module cannot supply annotations");
  state.compare.rightModuleName = "child";
  expired = true;
  const failed = read();
  assert.equal(failed.identities.left, first.identities.left);
  assert.equal(failed.options.leftModule.attributes[0].value, "A");
  assert.equal(failed.options.rightModule.attributeState, "unavailable");
  assert.notEqual(failed.identities.right, updated.identities.right);
  read();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].error, error);
  assert.equal(logs[0].side, "right");
});

test("a snapshot scope supplies its module before the graph is ready and isolates lookup errors by revision", () => {
  const left = source("A"), right = source("B");
  left.scope.moduleName = right.scope.moduleName = "child";
  const state = { compare: { active: true } };
  const logs = [], error = new Error("module attributes unavailable");
  const beginAttributes = createAttributeInspectionLog(details => logs.push(details));
  const read = () => readModuleAttributePanel(state, { beginAttributes,
    readCompareSource: side => side === "left" ? left : right });
  assert.equal(read().options.rightModule.attributes[0].value, "B");
  Object.defineProperty(right.modules[0], "attributes", { get() { throw error; } });
  assert.equal(read().options.rightModule.attributeState, "unavailable");
  assert.equal(read().options.leftModule.attributes[0].value, "A");
  right.document.sourceRevision++;
  read();
  assert.deepEqual(logs.map(item => item.documentRevision), [7, 8]);
  assert.equal(logs[0].error, error);
  assert.equal(logs[0].documentId, "netlist");
  assert.equal(logs[0].moduleName, "child");
  assert.deepEqual(logs[0].occurrencePath, ["u0"]);
});

test("Navigator clamps the selected module page on refresh and resets it for a new revision", () => {
  const input = source("selected");
  const currentModule = input.modules[0];
  currentModule.attributes = Array.from({ length: 205 }, (_, i) => annotation("row-" + i));
  const state = { compare: { active: false }, currentModule };
  const panel = { dataset: { moduleAttributePanel: "single" }, addEventListener() {}, querySelector: () => list };
  const list = { dataset: { inspectionList: "attributes:single" }, closest: () => panel };
  const moduleAttributes = { querySelectorAll: () => [panel] };
  const refresh = () => renderInspectorStats(state, { stats: {}, moduleAttributes },
    { readCompareSource: () => input, beginAttributes: createAttributeInspectionLog() });
  refresh();
  assert.doesNotMatch(moduleAttributes.innerHTML, />row-100</);
  openInspectionPage(list, 3);
  assert.match(list.innerHTML, />row-204</);
  refresh();
  assert.match(moduleAttributes.innerHTML, />row-204</);
  currentModule.attributes = currentModule.attributes.slice(0, 110);
  refresh();
  assert.match(moduleAttributes.innerHTML, />row-109</);
  input.document.sourceRevision++;
  refresh();
  assert.match(moduleAttributes.innerHTML, />row-0</);
  assert.doesNotMatch(moduleAttributes.innerHTML, />row-109</);
});
