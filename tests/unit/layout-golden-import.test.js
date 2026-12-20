import assert from "node:assert/strict";
import test from "node:test";
import { createAppState } from "../../src/app/appState.js";
import {
  applyLayoutGoldenState,
  resolveLayoutGoldenModule
} from "../../src/app/layoutGoldenImport.js";
import {
  getLayoutGoldenState,
  parseLayoutGolden
} from "../../src/domains/netlist/layout_golden.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { sourcePayloadForIdentity } from "../../src/app/design_source_identity.js";
import { createSourceIdentity } from "../../src/persistence/source_identity.js";
import { DEFAULT_MODULE_HIERARCHY_LIMITS } from "../../src/domains/netlist/module_hierarchy.js";
import { LEGACY_LAYOUT_POLICY } from "../support/legacy_layout_policy.js";

test("layout Golden import restores bounded layout and display state", () => {
  const source = {
    kind: "netlist-layout-golden",
    version: 2,
    moduleName: "top",
    nodes: [
      { id: "input:a", x: 10, y: 20, width: 80, height: 36 },
      { id: "cell:u0", x: 160, y: 20, width: 120, height: 72 }
    ],
    layoutOptions: {
      layoutPolicy: {
        ...structuredClone(LEGACY_LAYOUT_POLICY),
        name: "imported",
        spacing: { ...LEGACY_LAYOUT_POLICY.spacing, cellSpacing: 28, topPadding: 160 }
      },
      graphOverrides: {
        nodeProperties: { "cell:u0": { label: "renamed" } },
        cellPinDirections: { "cell:u0": { S: "top" } }
      },
      timingBadgeChoices: { u0: [{ pin: "Y", metric: "at" }] },
      timingBadgePositions: { u0: "top-left", invalid: 42 },
        display: {
          viewMode: "fanin",
          coneRootNodeId: "cell:u0",
          focusedRootNodeIds: ["cell:u1", "cell:u0"],
          focusedRootRefs: [{
            documentId: "document:primary",
            unitId: "top",
            kind: "cell",
            localId: "u1",
            occurrencePath: ["u_right"]
          }],
          activeFocusedRootNodeId: "cell:u1",
        coneDepth: 5,
        faninDepth: 0,
        fanoutDepth: 7,
        useFanoutHubs: false,
        collapseLargeGroups: true,
        expandedGroupIds: ["group:cells-0-49"]
      }
    }
  };

  const imported = getLayoutGoldenState(JSON.stringify(source));

  assert.equal(imported.moduleName, "top");
  assert.deepEqual(imported.nodePositions.get("cell:u0"), { x: 160, y: 20 });
  assert.deepEqual(imported.nodeSizes.get("input:a"), { width: 80, height: 36 });
  assert.equal(Object.hasOwn(imported.layoutPolicy.spacing, "wireLanePitch"), false);
  assert.equal(Object.hasOwn(imported.layoutPolicy, "features"), false);
  assert.deepEqual(imported.layoutPolicy, { name: "imported", spacing: {
    ...DEFAULT_LAYOUT_POLICY.spacing, cellSpacing: 28, topPadding: 160
  } });
  assert.equal(imported.graphOverrides.nodeProperties["cell:u0"].label, "renamed");
  assert.deepEqual(imported.timingBadgeChoices.u0, [{ pin: "Y", metric: "at" }]);
  assert.deepEqual(imported.timingBadgePositions, { u0: "top-left" });
  assert.equal(imported.display.viewMode, "fanin");
  assert.deepEqual(imported.display.focusedRootNodeIds, ["cell:u0", "cell:u1"]);
  assert.deepEqual(imported.display.focusedRootRefs[0].occurrencePath, ["u_right"]);
  assert.equal(imported.display.activeFocusedRootNodeId, "cell:u1");
  assert.equal(imported.display.coneDepth, 5);
  assert.equal(imported.display.faninDepth, 0);
  assert.equal(imported.display.fanoutDepth, 7);
  assert.equal(imported.display.useFanoutHubs, false);
  assert.equal(imported.display.expandedGroupIds.has("group:cells-0-49"), true);

  source.layoutOptions.graphOverrides.nodeProperties["cell:u0"].label = "changed";
  assert.equal(imported.graphOverrides.nodeProperties["cell:u0"].label, "renamed");

  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  applyLayoutGoldenState(state, imported);
  assert.deepEqual(state.nodePositions.get("cell:u0"), { x: 160, y: 20 });
  assert.equal(state.viewMode, "focused");
  assert.equal(state.coneRootNodeId, "cell:u0");
  assert.equal(state.activeFocusedRootNodeId, "cell:u1");
  assert.deepEqual(state.focusedRootRefs[0].occurrencePath, ["u_right"]);
  assert.equal(state.faninDepth, 0);
  assert.equal(state.fanoutDepth, 7);
  assert.equal(state.useFanoutHubs, false);
  assert.equal(state.collapseLargeGroups, false);
  assert.equal(state.expandedGroupIds.size, 0);
  assert.equal(resolveLayoutGoldenModule({ modules: [{ name: "top" }] }, imported).name, "top");
});

test("layout Golden import rejects unrelated or unusable JSON", () => {
  assert.throws(
    () => parseLayoutGolden("not-json"),
    /Invalid Golden JSON/
  );
  assert.throws(
    () => parseLayoutGolden({ kind: "other", version: 2, moduleName: "top", nodes: [] }),
    /Not a Netlist Graph Builder/
  );
  assert.throws(
    () => getLayoutGoldenState({
      kind: "netlist-layout-golden",
      version: 2,
      moduleName: "top",
      nodes: [{ id: "cell:u0", x: "bad", y: 0 }]
    }),
    /valid node positions/
  );
  assert.throws(
    () => resolveLayoutGoldenModule({ modules: [{ name: "other" }] }, { moduleName: "top" }),
    /load its Verilog netlist first/
  );
});

test("Golden v1/v2 remain compatible while v3 rejects a different source", () => {
  for (const version of [1, 2]) {
    const imported = getLayoutGoldenState({
      kind: "netlist-layout-golden",
      version,
      moduleName: "top",
      nodes: [{ id: "cell:u0", x: 1, y: 2 }]
    });
    assert.equal(resolveLayoutGoldenModule({ modules: [{ name: "top" }] }, imported, {
      domainId: "netlist",
      documentId: "current"
    }).name, "top");
  }

  const imported = getLayoutGoldenState({
    kind: "netlist-layout-golden",
    version: 3,
    domainId: "netlist",
    documentId: "netlist:old",
    unitId: "top",
    sourceIdentity: { name: "old.v", size: 100 },
    moduleName: "top",
    nodes: [{ id: "cell:u0", x: 1, y: 2 }]
  });
  assert.throws(() => resolveLayoutGoldenModule({ modules: [{ name: "top" }] }, imported, {
    domainId: "netlist",
    documentId: "netlist:new",
    sourceIdentity: { name: "new.v", size: 100 }
  }), /another document/);
});

test("Golden v3 restores current Focused modes and fingerprints source content", () => {
  const focused = getLayoutGoldenState({
    kind: "netlist-layout-golden",
    version: 3,
    domainId: "netlist",
    documentId: "document:primary",
    unitId: "top",
    sourceIdentity: { name: "same.v", size: 4, fingerprint: "fnv1a32:aaaa0000" },
    moduleName: "top",
    nodes: [{ id: "cell:u0", x: 1, y: 2 }],
    layoutOptions: { display: {
      viewMode: "focused",
      focusedRootNodeIds: ["cell:u0"],
      activeFocusedRootNodeId: "cell:u0"
    } }
  });
  assert.equal(focused.display.viewMode, "focused");
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  applyLayoutGoldenState(state, focused);
  assert.equal(state.viewMode, "focused");
  assert.deepEqual(state.focusedRootNodeIds, ["cell:u0"]);
  assert.deepEqual(state.focusedRootRefs, []);
  assert.throws(() => resolveLayoutGoldenModule({ modules: [{ name: "top" }] }, focused, {
    domainId: "netlist",
    documentId: "document:primary",
    sourceIdentity: { name: "same.v", size: 4, fingerprint: "fnv1a32:bbbb0000" }
  }), /another source/);
});

test("Golden tolerates renaming a single file but not re-identifying same-name modules across multiple files", () => {
  const a = { name: "a.v", text: "module top; endmodule" };
  const b = { name: "b.v", text: "module top(input a); endmodule" };
  const renamed = { ...a, name: "c.v" };
  const identity = (...files) => ({ sourceIdentity: createSourceIdentity(files[0].name,
    sourcePayloadForIdentity(files, files[0].text)) });
  const module = { name: "top" }, design = { modules: [module, { name: "top [b.v]", originalName: "top" }] };
  const resolve = (saved, current) => resolveLayoutGoldenModule(design, { moduleName: "top", identity: saved }, current);
  assert.equal(resolve(identity(a), identity(renamed)), module);
  assert.equal(resolve(identity(a, b), identity(a, b)), module);
  for (const current of [identity(renamed, b), identity(b, a), identity(a, { ...b, text: a.text })]) {
    assert.throws(() => resolve(identity(a, b), current), { code: "GOLDEN_SOURCE_MISMATCH", message: /names, contents and order/ });
  }
});

for (const viewMode of ["search-first", "hierarchy-overview"]) test(`${viewMode} Golden display state restores without stale roots`, () => {
  const imported = getLayoutGoldenState({
    kind: "netlist-layout-golden",
    version: 3,
    moduleName: "top",
    nodes: [{ id: "cell:u0", x: 1, y: 2 }],
    layoutOptions: { display: { viewMode, focusedRootNodeIds: ["cell:stale"] } }
  });
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  applyLayoutGoldenState(state, imported);
  assert.equal(state.viewMode, viewMode);
  assert.deepEqual(state.focusedRootNodeIds, []);
});

test("Golden resolves a known occurrence beyond tree coverage and checks the source, path and endpoint", () => {
  const top = { name: "top", sourceFile: "B", cells: Array.from({ length: 2000 }, (_, i) => ({ instance: `u${i}`, type: "leaf" })) };
  const mid = { name: "mid", sourceFile: "B", cells: [{ instance: "odd/name", type: "leaf" }] };
  top.cells.push({ instance: "m", type: "mid" });
  const leaf = { name: "leaf [B]", sourceFile: "B", originalName: "leaf" };
  const design = { modules: [top, mid, leaf, { name: "leaf", sourceFile: "A" }] };
  const read = (occurrencePath, moduleName = leaf.name, fingerprint = "same") => resolveLayoutGoldenModule(design, {
    moduleName, identity: { sourceIdentity: { fingerprint } },
    display: { occurrenceContext: { rootModuleName: "top", occurrencePath } }
  }, { sourceIdentity: { fingerprint: "same" } });
  for (const path of [["u1998"], ["u1999"], ["m", "odd/name"]]) assert.equal(read(path), leaf);
  for (const path of [["u2000"], ["m", "odd", "name"], ["missing", "odd/name"], ["m"]]) {
    assert.throws(() => read(path), { code: "OCCURRENCE_NOT_FOUND" });
  }
  assert.throws(() => read(["u1999"], "leaf"), { code: "OCCURRENCE_NOT_FOUND" });
  assert.throws(() => read(["u1999"], leaf.name, "different"), /another source/);
  let parent = top;
  const path = [];
  for (let i = 0; i <= DEFAULT_MODULE_HIERARCHY_LIMITS.maximumDepth; i++) {
    const child = { name: "level" + i, cells: [] };
    parent.cells.push({ instance: "next", type: child.name });
    design.modules.push(child);
    path.push("next");
    parent = child;
  }
  assert.throws(() => read(path, parent.name), { code: "OCCURRENCE_NOT_FOUND" });
  assert.equal(read(path.slice(1), design.modules.at(-2).name), design.modules.at(-2));
});

test("malformed v4/v5 occurrence fields cannot silently switch to a module definition", () => {
  for (const version of [4, 5]) {
    const load = occurrenceContext => getLayoutGoldenState({ kind: "netlist-layout-golden", version,
      moduleName: "leaf", nodes: [{ id: "cell:g", x: 0, y: 0 }],
      layoutOptions: { display: { occurrenceContext } } });
    for (const context of [undefined, null]) assert.equal(load(context).display.occurrenceContext, null);
    for (const context of [false, {}, { rootModuleName: "", occurrencePath: ["u"] },
      { rootModuleName: "top", occurrencePath: "u" }, { rootModuleName: "top", occurrencePath: [1] }]) {
      assert.throws(() => load(context), { code: "INVALID_GOLDEN_OCCURRENCE" });
    }
  }
});

test("Focused Golden without a usable root cannot retain stale focused state", () => {
  const imported = getLayoutGoldenState({
    kind: "netlist-layout-golden",
    version: 3,
    moduleName: "top",
    nodes: [{ id: "cell:u0", x: 1, y: 2 }],
    layoutOptions: { display: { viewMode: "focused" } }
  });
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  state.viewMode = "focused";
  state.focusedRootNodeIds = ["cell:stale"];
  state.activeFocusedRootNodeId = "cell:stale";

  applyLayoutGoldenState(state, imported);

  assert.equal(state.viewMode, "whole");
  assert.deepEqual(state.focusedRootNodeIds, []);
  assert.equal(state.activeFocusedRootNodeId, null);
});

test("Golden missing and nonnumeric fields never coerce to coordinates or zero depth", () => {
  const golden = { kind: "netlist-layout-golden", version: 2, moduleName: "top",
    sourceIdentity: { size: false },
    nodes: [{ id: "b", x: 0, y: 1 }, { id: "a", x: null, y: 4, width: false, height: " " }],
    layoutOptions: { display: { faninDepth: null, fanoutDepth: "  " } } };
  const result = getLayoutGoldenState(JSON.stringify(golden));
  assert.equal(result.nodePositions.has("a"), false);
  assert.equal(result.identity.sourceIdentity.size, null);
  assert.equal(result.nodeSizes.size, 0);
  assert.equal(result.display.faninDepth, null);
  assert.equal(result.display.fanoutDepth, null);
});
