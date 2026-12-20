import assert from "node:assert/strict";
import test from "node:test";
import { mergeNetlistSources } from "../../src/domains/netlist/design_merge.js";
import { remapComparePair } from "../../src/app/design_source_identity.js";
import { createCompareViewActions, preparePairCandidate } from "../../src/app/compare_view_candidate.js";
import { createAppState, createCompareState, restoreCompareWorkspace } from "../../src/app/appState.js";

const source = { name: "pair.v", text: `module top(input a,output y,z);
  mid left(.a(a),.y(y)); mid right(.a(a),.y(z)); endmodule
  module mid(input a,output y); BUF foo(.A(a),.Y(y)); endmodule` };
const before = mergeNetlistSources([source]).model;
const after = mergeNetlistSources([source, source]).model;
const [, original, , added] = after.modules;
const at = instance => ({ rootModuleName: "top", occurrencePath: [instance] });

test("only a previously resolved append can commit the same definition on both sides", () => {
  const elements = { leftModuleSelect: {}, rightModuleSelect: {} };
  const commits = [], failures = [], messages = [];
  const { assignCompareSideModule } = createCompareViewActions({
    elements, findDesignModule: name => after.modules.find(module => module.name === name),
    renderCompareModuleOptions() {}, commitSelection: (...args) => commits.push(args),
    setStatus: message => messages.push(message)
  });
  const occurrenceContexts = { left: at("left"), right: at("right") };
  assignCompareSideModule({ merged: { leftModule: original, rightModule: original, occurrenceContexts },
    retainWorkspace: true });
  assert.deepEqual(commits, [[original, original, occurrenceContexts, true]]);
  assert.equal(elements.leftModuleSelect.value, original.name);
  assert.equal(elements.rightModuleSelect.value, original.name);
  assignCompareSideModule({ leftModuleName: original.name, rightModuleName: original.name,
    onFailed: error => failures.push(error) });
  assert.equal(commits.length, 1);
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /different modules/);
  assert.deepEqual(messages, [failures[0].message]);
});

test("Compare append validates both exact occurrences after remapping the definition and its root", () => {
  const state = createAppState();
  const compare = state.compare;
  Object.assign(compare, { active: true, leftModuleName: "mid", rightModuleName: "mid",
    occurrenceContexts: { left: at("left"), right: at("right") } });
  const pair = remapComparePair(before, after, compare, original, original);
  assert.equal(pair.left.rootModuleName, "top [pair.v]");
  const candidate = preparePairCandidate(state, original, original, { mergedPair: pair, createCompareState, restoreCompareWorkspace });
  assert.deepEqual(candidate.compare.occurrenceContexts.right, { rootModuleName: "top [pair.v]", occurrencePath: ["right"] });
  assert.equal(candidate.viewportData, undefined);
  assert.deepEqual(compare.occurrenceContexts, { left: at("left"), right: at("right") });
  const targeted = remapComparePair(before, after, compare, original, added, "right");
  assert.deepEqual(targeted.right, { moduleName: added.name, rootModuleName: added.name, occurrencePath: [] });
  assert.deepEqual(targeted.left, pair.left);
  compare.occurrenceContexts.right = at("left");
  assert.throws(() => remapComparePair(before, after, compare, original, original), /distinct targets/);
  compare.occurrenceContexts.right = null;
  assert.deepEqual(remapComparePair(before, after, compare, original, original).right.occurrencePath, []);
  compare.occurrenceContexts.left = at("gone");
  assert.throws(() => remapComparePair(before, after, compare, original, original), /Compare A occurrence is unavailable/);
  compare.occurrenceContexts.left = null;
  assert.throws(() => remapComparePair(before, after, compare, original, original), /distinct targets/);
});
