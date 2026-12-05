import assert from "node:assert/strict";
import test from "node:test";
import {
  canStepViewHistory,
  createViewHistory,
  createViewHistoryEntry,
  pushViewHistory,
  remapHistoryAfterAppend,
  stepViewHistory
} from "../../src/app/viewHistory.js";

function state(moduleName, overrides = {}) {
  return {
    currentModule: { name: moduleName },
    viewMode: "whole",
    focusedRootNodeIds: [],
    coneDepth: 3,
    faninDepth: 3,
    fanoutDepth: 3,
    selectedNodeId: null,
    selectedNet: null,
    transform: { x: 0, y: 0, scale: 1 },
    ...overrides
  };
}

test("view history records selection, Focused roots and viewport as one snapshot", () => {
  let history = createViewHistory();
  history = pushViewHistory(history, createViewHistoryEntry(state("top")));
  history = pushViewHistory(history, createViewHistoryEntry(state("top", {
    viewMode: "focused",
    focusedRootNodeIds: ["cell:u1"],
    selectedNodeId: "cell:u1",
    transform: { x: 8, y: -4, scale: 2 }
  })));
  const previous = stepViewHistory(history, -1).entry;
  assert.equal(previous.viewMode, "whole");
  assert.deepEqual(previous.focusedRootNodeIds, []);
  assert.deepEqual(previous.transform, { x: 0, y: 0, scale: 1 });
  assert.equal(canStepViewHistory(history, 1), false);
});

test("view history truncates the forward branch and honors its bound", () => {
  let history = createViewHistory(2);
  for (const name of ["a", "b", "c"]) history = pushViewHistory(history, createViewHistoryEntry(state(name)));
  assert.deepEqual(history.entries.map((entry) => entry.moduleName), ["b", "c"]);
  history = stepViewHistory(history, -1).history;
  history = pushViewHistory(history, createViewHistoryEntry(state("branch")));
  assert.deepEqual(history.entries.map((entry) => entry.moduleName), ["b", "branch"]);
  assert.equal(canStepViewHistory(history, 1), false);
});

test("view history preserves transaction metadata without duplicating equal snapshots", () => {
  const first = createViewHistoryEntry(state("top"), {
    transactionId: "view:1",
    label: "Select cell",
    affectedSessionIds: ["single:primary"]
  });
  const second = createViewHistoryEntry(state("top"), {
    transactionId: "view:2",
    label: "Focus viewport",
    affectedSessionIds: ["single:primary"]
  });
  const history = pushViewHistory(pushViewHistory(createViewHistory(), first), second);

  assert.equal(history.entries.length, 1);
  assert.equal(history.entries[0].transactionId, "view:1");
  assert.equal(history.entries[0].label, "Select cell");
  assert.deepEqual(history.entries[0].affectedSessionIds, ["single:primary"]);
});

test("compare snapshots keep side-specific viewport identity", () => {
  const entry = createViewHistoryEntry(state("top", {
    compare: {
      active: true,
      leftModuleName: "top",
      rightModuleName: "top_Flex",
      selectedName: "u1",
      selectedKind: "cell",
      selectedSide: "right",
      layout: "horizontal",
      outputName: "out",
      wholeRequested: false,
      focusedRootNodeIds: { left: ["cell:l"], right: ["cell:r"] },
      activeFocusedRootNodeId: { left: "cell:l", right: "cell:r" },
      focusedRootsSynchronized: false,
      transforms: { left: { x: 1, y: 2, scale: 1.2 }, right: { x: 3, y: 4, scale: 1.4 } }
    }
  }));
  assert.equal(entry.kind, "compare");
  assert.deepEqual(entry.compare.transforms.right, { x: 3, y: 4, scale: 1.4 });
  assert.equal(entry.compare.layout, "horizontal");
  assert.deepEqual(entry.compare.focusedRootNodeIds, { left: ["cell:l"], right: ["cell:r"] });
  assert.equal(entry.compare.viewModes.left, "focused");
  assert.equal(entry.compare.focusedRootsSynchronized, false);
});

test("compare snapshots keep side-specific layout overrides", () => {
  const entry = createViewHistoryEntry(state("top", {
    compare: {
      active: true,
      leftModuleName: "top",
      rightModuleName: "top_Flex",
      focusedRootNodeIds: { left: [], right: [] },
      activeFocusedRootNodeId: { left: null, right: null },
      transforms: { left: { x: 0, y: 0, scale: 1 }, right: { x: 0, y: 0, scale: 1 } },
      nodePositions: {
        left: new Map([["cell:left", { x: 10, y: 20 }]]),
        right: new Map([["cell:right", { x: 30, y: 40 }]])
      },
      nodeSizes: { left: new Map(), right: new Map() },
      graphOverrides: {
        left: { nodeProperties: {}, cellPinDirections: {} },
        right: { nodeProperties: {}, cellPinDirections: {} }
      }
    }
  }));
  assert.deepEqual(entry.compare.overrides.left.nodePositions, [["cell:left", { x: 10, y: 20 }]]);
  assert.deepEqual(entry.compare.overrides.right.nodePositions, [["cell:right", { x: 30, y: 40 }]]);
});

test("Compare click-to-locate can be undone independently and older history inherits viewport sync", () => {
  const compare = { active: true, synchronized: false };
  let history = pushViewHistory(createViewHistory(), createViewHistoryEntry(state("top", { compare })));
  compare.selectionSynchronized = true;
  history = pushViewHistory(history, createViewHistoryEntry(state("top", { compare })));
  const undone = stepViewHistory(history, -1);
  assert.equal(undone.entry.compare.selectionSynchronized, false);
  assert.equal(undone.entry.compare.synchronized, false);
  const redone = stepViewHistory(undone.history, 1);
  assert.equal(redone.entry.compare.selectionSynchronized, true);
  assert.equal(redone.entry.compare.synchronized, false);
});

test("view history snapshots layout overrides without retaining graph or scene objects", () => {
  const entry = createViewHistoryEntry(state("top", {
    nodePositions: new Map([["cell:u1", { x: 10, y: 20 }]]),
    nodeSizes: new Map([["cell:u1", { width: 120, height: 48 }]]),
    graphOverrides: { nodeProperties: { "cell:u1": { label: "adjusted" } }, cellPinDirections: {} }
  }));
  assert.deepEqual(entry.overrides.nodePositions, [["cell:u1", { x: 10, y: 20 }]]);
  assert.equal("graph" in entry, false);
  assert.equal("scene" in entry, false);
});

test("view history preserves occurrence context for hierarchical navigation", () => {
  const entry = createViewHistoryEntry(state("child", {
    occurrenceContext: { rootModuleName: "top", occurrencePath: ["u_left", "u_leaf"] }
  }));
  assert.deepEqual(entry.occurrenceContext, {
    rootModuleName: "top",
    occurrencePath: ["u_left", "u_leaf"]
  });
  entry.occurrenceContext.occurrencePath.push("mutated");
  const next = createViewHistoryEntry(state("child", {
    occurrenceContext: { rootModuleName: "top", occurrencePath: ["u_left", "u_leaf"] }
  }));
  assert.deepEqual(next.occurrenceContext.occurrencePath, ["u_left", "u_leaf"]);
});

test("view history preserves canonical occurrence-aware Focused root refs", () => {
  const state = {
    currentModule: { name: "leaf" },
    occurrenceContext: { rootModuleName: "top", occurrencePath: ["u_left"] },
    viewMode: "focused",
    focusedRootNodeIds: ["cell:u_left"],
    focusedRootRefs: [{ documentId: "doc:1", unitId: "leaf", kind: "cell", localId: "leaf", occurrencePath: ["u_left"] }],
    activeFocusedRootNodeId: "cell:u_left",
    coneDepth: 3, faninDepth: 2, fanoutDepth: 2,
    selectedNodeId: "cell:u_left", selectedNet: null,
    transform: { x: 0, y: 0, scale: 1 },
    presentationPolicy: { gateSymbolMode: "rectangle" },
    nodePositions: new Map(), nodeSizes: new Map(), graphOverrides: { nodeProperties: {}, cellPinDirections: {} },
    compare: { active: false }
  };
  const entry = createViewHistoryEntry(state);
  entry.focusedRootRefs[0].occurrencePath.push("mutated");
  assert.deepEqual(entry.focusedRootRefs[0].occurrencePath, ["u_left", "mutated"]);
  assert.deepEqual(state.focusedRootRefs[0].occurrencePath, ["u_left"]);
  const next = createViewHistoryEntry(state);
  assert.deepEqual(next.focusedRootRefs[0].occurrencePath, ["u_left"]);
});

test("Single history snapshots and remaps canonical selected refs independently of projected node IDs", () => {
  const selected = { documentId: "d", unitId: "leaf", kind: "input", localId: "a", occurrencePath: ["u_left"] };
  const entry = createViewHistoryEntry(state("leaf", { selectedNodeId: "input:a_0_" }), {}, selected);
  selected.occurrencePath.push("changed");
  selected.localId = "changed";
  assert.equal(entry.selectedObjectRef.localId, "a");
  assert.deepEqual(entry.selectedObjectRef.occurrencePath, ["u_left"]);
  let history = pushViewHistory(createViewHistory(), entry);
  entry.selectedObjectRef.localId = "changed";
  assert.deepEqual(history.entries[0].selectedObjectRef, {
    documentId: "d", unitId: "leaf", kind: "input", localId: "a", occurrencePath: ["u_left"]
  });
  history = remapHistoryAfterAppend(history, [{ name: "leaf" }], [{ name: "leaf_renamed" }]);
  assert.equal(history.entries[0].selectedObjectRef.unitId, "leaf_renamed");
  assert.equal(history.entries[0].selectedObjectRef.localId, "a");
});
