import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { createModuleConnectivityTemplate } from "../../src/domains/netlist/hierarchy_template_builder.js";
import { importTimingSource } from "../../src/domains/netlist/timing_import.js";
import { findGraphPinSelection } from "../../src/domains/netlist/graph_object_refs.js";

const rows = (count, make) => Array.from({ length: count }, (_, index) => make(index));

test("Timing walks resolved child references without rescanning ordinary gates per occurrence", () => {
  for (const count of [1, 100, 500]) {
    const modules = parseVerilog("module Leaf(input a,output z); BUF b(.A(a),.Z(z)); endmodule " +
      "module Wrapper(); Leaf sub(); endmodule module Top(); " +
      rows(count, i => "Wrapper u" + i + "();").join(" ") + " endmodule").modules;
    let reads = 0;
    modules[1].cells.push(...rows(100, i => ({ get type() { reads++; return "BUF"; }, instance: "x" + i, pins: [] })));
    const timing = importTimingSource("@module Top\nu0/sub/b/A 2 1 -1").timing;
    const graph = buildWorkspaceGraph(modules[0], { moduleLibrary: modules, timing });
    assert.equal(graph.timingSummary.matchedRecordCount, 1);
    assert.equal(reads, 100);
  }
});

for (const hierarchy of [false, true]) test("expression input evidence scales with pin count, hierarchy=" + hierarchy, () => {
  function measure(count) {
    const modules = parseVerilog("module Top(input a,b,output y); M x(" +
      rows(count, i => ".I" + i + "(a & b)").join(",") + ",.Y(y)); endmodule module M(" +
      rows(count, i => "input I" + i).join(",") + ",output Y); endmodule").modules;
    let reads = 0;
    for (const pin of modules[0].cells[0].pins) {
      const value = pin.pin;
      Object.defineProperty(pin, "pin", { get() { reads++; return value; } });
    }
    const build = () => hierarchy
      ? createModuleConnectivityTemplate(modules[0], new Map(modules.map(m => [m.name, m])))
      : buildWorkspaceGraph(modules[0], { moduleLibrary: modules });
    const first = build();
    const visits = reads;
    assert.deepEqual(build(), first);
    if (hierarchy) assert.equal(first.cellByInstance.get("x").pins.length, count + 1);
    else assert.equal(first.edges.length, 3 * count + 1);
    return visits;
  }
  const small = measure(32), large = measure(128);
  assert.ok(large <= 5 * small, "pin visits: " + small + " -> " + large);
});

test("pin highlighting reuses exact adjacency and retains adapter order across invalidation", () => {
  const node = { id: "cell:u", kind: "cell", portDescriptors: [{ rawPin: "A", pin: "slot", logicalPins: ["bit"] }] };
  let reads = 0;
  const unused = rows(500, id => ({ id, get target() { reads++; return "b"; }, source: "a" }));
  const edge = { id: "direct", source: "a", target: node.id, targetPin: "slot", busAdapterNodeId: "J" };
  const loop = { ...edge, id: "loop", source: node.id, sourcePin: "slot", busAdapterNodeId: "K" };
  const peer = { ...edge, id: "peer", target: "other" }, second = { ...loop, id: "second", source: "other", target: "a" };
  const graph = { nodes: [node], edges: [...unused, second, edge, loop, peer] };
  const select = () => findGraphPinSelection(graph, node.id, "bit");
  assert.deepEqual(select().edgeIds, ["direct", "loop", "second", "peer"]);
  reads = 0;
  for (let i = 0; i < 20; i++) assert.deepEqual(select().edgeIds, ["direct", "loop", "second", "peer"]);
  assert.equal(reads, 0);
  graph.edges = [loop];
  assert.deepEqual(select().edgeIds, ["loop"]);
  graph.edges.push(edge);
  assert.deepEqual(select().edgeIds, ["loop", "direct"]);
  graph.nodes = [];
  assert.deepEqual(select(), {});
  graph.nodes.push(node);
  assert.deepEqual(select().pinIds, ["bit", "slot"]);
});

test("a failed pin adjacency read never publishes a partial index", () => {
  const failure = new Error("unreadable terminal");
  let fault = true;
  const graph = { nodes: [{ id: "u", kind: "cell", ports: [{ pin: "A" }] }],
    edges: [{ id: "wire", source: "x", targetPin: "A", get target() { if (fault) throw failure; return "u"; } }] };
  assert.throws(() => findGraphPinSelection(graph, "u", "A"), error => error === failure);
  fault = false;
  assert.deepEqual(findGraphPinSelection(graph, "u", "A").edgeIds, ["wire"]);
});
