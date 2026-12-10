import assert from "node:assert/strict";
import test from "node:test";
import { createNavigationPort } from "../../src/app/remote_navigation_port.js";
import { queryCrossHierarchyPath } from "../../src/domains/netlist/cross_hierarchy_path.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

test("remote selection round-trips the displayed occurrence in Single and Compare", async () => {
  const design = parseVerilog(`
module top(input a, output y);
  wire middle;
  child u_left(.a(a), .y(middle));
  child u_right(.a(middle), .y(y));
endmodule
module child(input a, output y);
  BUF_X1 gate0(.A(a), .Z(y));
endmodule`);
  const documentId = "netlist:selection", rootModuleName = "top";
  const port = localId => ({ documentId, unitId: "top", kind: "port", localId });
  const { visibleGraph: graph } = await queryCrossHierarchyPath(design,
    { documentId, rootModuleName, starts: [port("a")], ends: [port("y")] });
  const left = graph.nodes.find(node => node.kind === "cell" && node.hierarchyPath[0] === "u_left");
  const right = graph.nodes.find(node => node.kind === "cell" && node.hierarchyPath[0] === "u_right");
  assert.ok(left && right);
  const full = { moduleName: "top", nodes: [], edges: [] };
  const sides = { left: graph, right: graph }, fullGraphs = { left: full, right: full };
  const comparable = { active: false, leftModuleName: "top", rightModuleName: "top", graphs: sides, fullGraphs,
    focusedRootNodeIds: {}, activeFocusedRootNodeId: {}, transforms: {}, graphOverrides: {}, nodePositions: {}, nodeSizes: {} };
  const state = { graph, fullGraph: full, design, currentModule: { name: "top" },
    document: { documentId, sourceRevision: 7 }, selectedNodeId: right.id, compare: comparable,
    presentationPolicy: {}, layoutPolicy: {}, viewHistory: { index: 0, entries: [] } };
  const selections = { left: { kind: "cross-path", localId: left.id } };
  const commands = createNavigationPort({ state, getElements: () => ({}), readSelection: side => selections[side],
    domainWorkbench: { navigation: { read: () => null } },
    actions: {
      setSelectedNode: id => { state.selectedNodeId = id; },
      selectCompareObject: (kind, localId, focus, side, record, { localOnly }) => {
        assert.ok(["cross-path", "net"].includes(kind));
        assert.deepEqual([focus, side, record, localOnly], [false, "left", true, true]);
        selections[side] = { kind, localId };
      }
    } });
  const invoke = (action, args = [], opts = {}) => commands({ name: "selection " + action, args, opts });
  const single = (await invoke("get")).selection;
  assert.equal(single.id, right.id);
  assert.equal(single.name, "gate0");
  assert.equal(single.moduleName, "child");
  assert.deepEqual(single.occurrencePath, ["u_right"]);
  assert.deepEqual(single.objectRef, right.objectRef);
  assert.deepEqual((await invoke("set", [JSON.stringify(single)])).selection, single);

  const rootPort = graph.nodes.find(node => node.objectRef?.localId === "a" && !node.objectRef.occurrencePath);
  assert.ok(rootPort);
  state.currentModule = { name: "child" };
  state.occurrenceContext = { rootModuleName, occurrencePath: ["u_right"] };
  state.graph = { ...graph, moduleName: "child" };
  state.selectedNodeId = rootPort.id;
  const portSelection = (await invoke("get")).selection;
  assert.deepEqual(portSelection.occurrencePath, []);
  assert.deepEqual((await invoke("set", [JSON.stringify(portSelection)])).selection, portSelection);

  comparable.active = true;
  const sideA = { side: "A" };
  assert.deepEqual((await invoke("get", [], sideA)).selection.occurrencePath, ["u_left"]);
  const pickedRight = (await invoke("set", [right.id], sideA)).selection;
  assert.deepEqual(pickedRight.occurrencePath, ["u_right"]);
  assert.equal((await invoke("get", [], { side: "B" })).selection, null);
  await assert.rejects(invoke("set", [JSON.stringify({ ...pickedRight, occurrencePath: ["u_left"] })], sideA),
    { code: "STALE_REFERENCE" });
  sides.left = full;
  assert.equal((await invoke("get", [], sideA)).selection, null);
  await assert.rejects(invoke("set", [right.id], sideA), { code: "OBJECT_NOT_FOUND" });

  const summary = { net: "overview-summary", overviewSummary: { kind: "direct" } };
  sides.left = { moduleName: "child", nodes: [], edges: [summary], view: { mode: "hierarchy-overview" } };
  comparable.leftModuleName = "child";
  comparable.occurrenceContexts = { left: { rootModuleName, occurrencePath: ["u_left"] } };
  selections.left = { kind: "net", localId: summary.net };
  const overviewSelection = (await invoke("get", [], sideA)).selection;
  assert.deepEqual([overviewSelection.rootModuleName, overviewSelection.occurrencePath], [rootModuleName, ["u_left"]]);
  assert.deepEqual((await invoke("set", [JSON.stringify(overviewSelection)], sideA)).selection, overviewSelection);
  comparable.occurrenceContexts.left = { rootModuleName, occurrencePath: ["u_right"] };
  await assert.rejects(invoke("set", [JSON.stringify(overviewSelection)], sideA), { code: "STALE_REFERENCE" });
  assert.deepEqual((await invoke("get", [], sideA)).selection.occurrencePath, ["u_right"]);
});
