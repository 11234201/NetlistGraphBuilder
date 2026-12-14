import test from "node:test";
import assert from "node:assert/strict";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { inspectGraphNet, inspectGraphPortGroup } from "../../src/analysis/graphInspector.js";
import { immutableSnapshot, adoptWorkerSnapshot } from "../../src/foundation/immutable_snapshot.js";
import { renderObjectDetails } from "../../src/ui/objectDetailsPanel.js";
import { inspectNetAttributes } from "../../src/analysis/inspection_attributes.js";

test("legacy bitTarget records narrow only a known root and respect an exact key", () => {
  const data = [{ value: "all" }, { value: "one", bitTarget: "data[1]" }, { value: "two", bitTarget: "data[2]" }];
  const graph = { netAttributes: { data, "data[2]": [{ value: "exact" }] } };
  assert.deepEqual(inspectNetAttributes(graph, "data").attributes, data);
  assert.deepEqual(inspectNetAttributes(graph, "data[1]").attributes, data.slice(0, 2));
  assert.deepEqual(inspectNetAttributes(graph, "data[2]").attributes, graph.netAttributes["data[2]"]);
});

function build(text, connectionMode = "bus", showAliases = false) {
  const [module] = parseVerilog(text).modules;
  return buildWorkspaceGraph(module, { connectionMode, showAliases });
}
const values = result => result.attributes.map(entry => entry.value);
const range = (graph, signalId, left, right) => inspectGraphNet(graph, signalId, { signalRange: { signalId, left, right } });

test("inherited names never become annotations and own names survive snapshots", async () => {
  for (const name of ["constructor", "toString", "__proto__"]) {
    const make = target => build(`module t(input ${name}, output y);
      // net: ${target}, type = attr, tag=yes
      BUF u(.A(${name}),.Y(y)); endmodule`);
    assert.deepEqual(values(inspectGraphNet(make("y"), name)), []);
    const graph = make(name);
    for (const snapshot of [graph, immutableSnapshot(graph), await adoptWorkerSnapshot(structuredClone(graph))]) {
      assert.deepEqual(values(inspectGraphNet(snapshot, name)), ["yes"]);
    }
  }
});

for (const mode of ["bus", "bits"]) {
  test(`${mode} respects selected intervals, port groups and reversed graph arrays`, () => {
    const full = build(`module t(input [7:0] data, input [7:0] mask, output [7:0] y);
      // net: data, type = attr, tag=all
      // net: data[6:4], type = attr, tag=slice
      // net: data[1], type = attr, tag=one
      // port: data[7], type = attr, tag=seven
      // port: data[1], type = attr, tag=one
      assign y=data^mask; endmodule`, mode);
    const before = structuredClone(full);
    for (const graph of [full, { ...full, nodes: full.nodes.toReversed(), edges: full.edges.toReversed() }]) {
      assert.deepEqual(values(range(graph, "data", 7, 5)), ["all", "slice"]);
      assert.deepEqual(values(inspectGraphNet(graph, "data[1]")), ["all", "one"]);
      assert.deepEqual(values(inspectGraphPortGroup(graph, "data", "input")), ["seven", "one"]);
    }
    assert.deepEqual(full, before);
  });

  test(`${mode} follows only folded positions and preserves distinct annotations in source order`, () => {
    for (const [assignment, output] of [["a[4:7]", 3], ["a[0:7]", 7]]) {
      const source = `module t(input [0:7] a, output [${output}:0] y);
        // net: a[6], type = attr, keep=inside, keep=inside
        // net: a[5], type = attr, keep=outside
        // net: y, type = attr, keep=direct
        assign y=${assignment}; endmodule`;
      const graph = build(source, mode);
      const selected = range(graph, "y", 1, 1);
      assert.deepEqual(values(selected), ["inside", "inside", "direct"]);
      assert.deepEqual(values(range(graph, "a", 6, 6)), values(selected));
      assert.match(renderObjectDetails(selected), /a\[6\]/);
      assert.deepEqual(values(range(build(source, mode, true), "y", 1, 1)), ["direct"]);
    }
  });
}

test("a compact branch uses its selected range and does not expand the declaration", () => {
  const graph = build(`module t(input [65535:0] data,input [32767:0] b,output y);
    // net: data, type = attr, tag=all
    // net: data[65535], type = attr, tag=high
    // net: data[1], type = attr, tag=low
    assign y=data[65535:32768]==b; endmodule`);
  assert.deepEqual(values(inspectGraphNet(graph, "data[65535:32768]")), ["all", "high"]);
  assert.ok(graph.edges.length <= 4);
});

test("bare roots preserve nonzero declaration bounds including single-position ranges", () => {
  for (const width of ["7:4", "7:7"]) {
    const graph = build(`module t(input [${width}] data,output y);
      // net: data[7], type = attr, tag=high
      // net: data[1], type = attr, tag=outside
      BUF u(.A(data[7]),.Y(y)); endmodule`, "bits");
    assert.deepEqual(values(inspectGraphNet(graph, "data")), ["high"]);
  }
});

test("escaped scalar and true bit keep independent identities", () => {
  const graph = build(String.raw`module t(input a,b,output y,z);
    // net: data[1], type = attr, tag=bit
    // net: \data[1] , type = attr, tag=escaped
    wire [1:0] data; wire \data[1] ;
    BUF d0(.A(a),.Y(data[1])); BUF d1(.A(b),.Y(\data[1] ));
    BUF u0(.A(data[1]),.Y(y)); BUF u1(.A(\data[1] ),.Y(z)); endmodule`, "bits");
  assert.deepEqual(values(inspectGraphNet(graph, "data[1]")), ["bit"]);
  assert.deepEqual(values(inspectGraphNet(graph, graph.signalConnections.signalIds["data[1]"])), ["escaped"]);
});
