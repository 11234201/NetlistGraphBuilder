import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { netlistPathIndex, netPathKey } from "../../src/domains/netlist/show_path.js";
import { netlistPathContext } from "../../src/app/show_path_context.js";

const source = "module t(input [3:0] a,output [3:0] y); assign y[3]=a[3]; assign y[2]=a[2]; assign y[1]=a[1]; assign y[0]=a[0]; endmodule";
function context(text = source, selectedObjectRef = null, side = null) {
  const graph = buildWorkspaceGraph(parseVerilog(text).modules[0]);
  const session = { unitId: "t", sessionId: side ? `compare:${side}` : "single:primary", selectedObjectRef,
    focusedRootRefs: [], viewMode: "whole" };
  return { graph, current: netlistPathContext({ document: { documentId: "d", sourceRevision: 1 }, session, side,
    graph, full: graph, selectedKey: "input:a_0_", feature: { pathIndex: netlistPathIndex } }) };
}
const query = (current, key, end) => current.index().query({ enabled: true, starts: [key], ends: end ? [end] : [] });

test("ordinary selection reads do not build a Show Path index", () => {
  const graph = buildWorkspaceGraph(parseVerilog(source).modules[0]);
  const current = netlistPathContext({ document: { documentId: "d", sourceRevision: 1 },
    session: { unitId: "t", focusedRootRefs: [], selectedObjectRef: { kind: "input", localId: "a" } },
    graph, full: graph, selectedKey: "input:a_0_", feature: { pathIndex() { assert.fail("eager path index"); } } });
  assert.equal(current.selectedKey, "input:a_0_");
});

test("Show Path uses every bit of a selected whole port in Single and Compare", () => {
  for (const side of [null, "left", "right"]) {
    const { graph, current } = context(source, { kind: "input", localId: "a" }, side);
    const before = JSON.stringify(graph), path = query(current, current.resolveSelectedKey());
    assert.equal(path.status, "complete");
    assert.equal([...path.nodeIds].filter(id => id.startsWith("input:")).length, 4);
    assert.equal([...path.nodeIds].filter(id => id.startsWith("output:")).length, 4);
    assert.equal(JSON.stringify(graph), before);
    const key = current.searchKey({ moduleName: "t", target: { kind: "port", direction: "input", name: "a" } });
    assert.equal(key, current.resolveSelectedKey());
    const output = current.searchKey({ moduleName: "t", target: { kind: "port", direction: "output", name: "y" } });
    assert.equal(query(current, key, output).endCount, 4);
    const restored = netlistPathIndex(structuredClone(graph)).query({ enabled: true, starts: [key], ends: [output] });
    assert.equal(restored.startCount, 4);
    assert.equal(restored.endCount, 4);
  }
});

test("Show Path search and selected net ranges resolve the same exact lanes", () => {
  const { current } = context(source, { kind: "net", localId: "y[3:2]" });
  const key = current.searchKey({ moduleName: "t", target: { kind: "net", name: "y[3:2]" } });
  assert.ok(current.index().endpoints.has(key));
  assert.equal(key, current.resolveSelectedKey());
  const path = query(current, key);
  assert.equal(path.status, "complete");
  assert.equal(path.nodeIds.has("input:a_3_"), true);
  assert.equal(path.nodeIds.has("input:a_2_"), true);
  assert.equal(path.nodeIds.has("input:a_1_"), false);
  assert.equal(path.nodeIds.has("input:a_0_"), false);
});

test("Show Path keeps existing scalar keys and exact escaped scalar identities", () => {
  const { graph, current } = context(String.raw`module t(input [1:0] a,input b,output z); wire \a[1] ;
    assign \a[1] =b; BUF u(.A(\a[1] ),.Y(z)); endmodule`);
  const name = graph.edges.find(edge => edge.target === "cell:u").net;
  const key = current.searchKey({ moduleName: "t", target: { kind: "net", name } });
  assert.equal(key, netPathKey(name));
  const path = query(current, key);
  assert.equal(path.nodeIds.has("input:b"), true);
  assert.equal([...path.nodeIds].some(id => id.startsWith("input:a")), false);
  assert.equal(current.searchKey({ moduleName: "other", target: { kind: "net", name } }), null);
});

test("Show Path exposes compact partial range diagnostics instead of an invented bit path", () => {
  const { current } = context("module t(input [8191:0] a,output [8191:0] y); assign y=a; endmodule",
    { kind: "net", localId: "a[3:0]" });
  const path = query(current, current.resolveSelectedKey(), "output:y");
  assert.equal(path.status, "partial");
  assert.ok(path.reasons.includes("signal-range-boundary"));
  assert.equal(path.nodeIds.size, 0);
  assert.equal(path.edgeIds.size, 0);
  assert.ok(path.boundaryDiagnostics.some(item => item.code === "signal-range-boundary"));
});
