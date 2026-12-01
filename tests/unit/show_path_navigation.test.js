import test from "node:test";
import assert from "node:assert/strict";
import { locateNetlistPathNode } from "../../src/app/show_path_navigation.js";
import { netlistFeature } from "../../src/domains/netlist/netlist_feature.js";

function pathGraph() {
  const document = netlistFeature.importSource({ text: `module top(input a,input b,output z);
    wire p; BUF U(.A(a),.Y(p)); NAND2 G(.A(p),.B(b),.Y(z)); endmodule` });
  return netlistFeature.queryView(document, { unitId: "top",
    showPath: { enabled: true, starts: ["input:a"], ends: ["output:z"] } },
  { transforms: { useFanoutHubs: false } }).visibleGraph;
}

test("Compare path side inputs locate their geometry without selecting a synthetic port", () => {
  const graph = pathGraph(), boundary = graph.nodes.find(node => node.kind === "focus-input");
  assert.equal(boundary.ref.name, "b");
  assert.ok(!graph.nodes.some(node => node.id === "input:b"));
  for (const side of ["left", "right"]) {
    const focused = [], previousSelection = { kind: "cell", localId: "U" };
    let selection = previousSelection;
    locateNetlistPathNode(boundary, { side,
      selectSingle() { assert.fail("Compare navigation must not touch the Single selection"); },
      selectCompare(kind, name) { selection = { kind, localId: name }; },
      focus(node, targetSide) { focused.push({ node, side: targetSide }); } });
    assert.deepEqual(focused, [{ node: boundary, side }]);
    assert.equal(selection, previousSelection);
  }
});

test("real Compare path objects retain canonical selection and focus on their own side", () => {
  const graph = pathGraph();
  for (const side of ["left", "right"]) for (const [id, kind, name] of [
    ["cell:U", "cell", "U"], ["input:a", "port", "a"], ["output:z", "port", "z"]
  ]) {
    const selected = [];
    const result = locateNetlistPathNode(graph.nodes.find(node => node.id === id), { side,
      selectSingle() { assert.fail("Compare navigation must not touch the Single selection"); },
      selectCompare(...args) { selected.push(args); return "located"; },
      focus() { assert.fail("Canonical Compare selection owns its focus operation"); } });
    assert.deepEqual(selected, [[kind, name, true, side]]);
    assert.equal(result, "located");
  }
});

test("Single path objects keep selection followed by the shared focus operation", () => {
  const node = pathGraph().nodes.find(node => node.id === "cell:U"), operations = [];
  locateNetlistPathNode(node, { side: null,
    selectSingle(...args) { operations.push(["select", ...args]); },
    selectCompare() { assert.fail("Single navigation must not change Compare selection"); },
    focus(...args) { operations.push(["focus", ...args]); } });
  assert.deepEqual(operations, [["select", node.id, false], ["focus", node, null]]);
});

test("display boundary focus failures reach the Show Path operation boundary unchanged", async () => {
  const original = new Error("boundary focus failed", { cause: new Error("viewport unavailable") });
  for (const kind of ["focus-input", "focus-output", "boundary"]) {
    const node = { id: "display:" + kind, kind, label: "display cut" };
    for (const asynchronous of [false, true]) {
      const navigate = () => locateNetlistPathNode(node, { side: "right",
        selectSingle() { assert.fail("Unexpected Single selection"); },
        selectCompare() { assert.fail("Display boundaries must not create canonical selection"); },
        focus(target, side) {
          assert.equal(target, node); assert.equal(side, "right");
          if (asynchronous) return Promise.reject(original);
          throw original;
        } });
      if (asynchronous) await assert.rejects(navigate, error => error === original);
      else assert.throws(navigate, error => error === original);
    }
  }
});
