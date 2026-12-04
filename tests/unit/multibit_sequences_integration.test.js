import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { createModuleConnectionResolver } from "../../src/netlist/connection_resolver.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { createSignalIntervalIndex } from "../../src/netlist/signal_interval_index.js";

const fixture = (name) => readFile(new URL(`../fixtures/multibit/${name}`, import.meta.url), "utf8");
const parse = (source) => parseVerilog(source).modules[0];

test("the original concatenation, repeat and slice sample preserves positional terminal facts", async () => {
  const module = parse(await fixture("04_concat_replicate.v"));
  const before = structuredClone(module);
  const resolver = createModuleConnectionResolver(module);
  assert.deepEqual(module.assigns.map((assign) => resolver.getAssignSequence(assign).rhs.width), [13, 24, 4]);
  const graph = buildSchematicGraph(module);
  const index = createSignalIntervalIndex(graph.signalConnections);

  const low = index.queryDrivers({ signalId: "y_concat", left: 0, right: 0 });
  assert.equal(low.partial, false);
  assert.deepEqual(low.matches.map(({ endpoint }) => endpoint.nodeId), ["input:c"]);
  const middle = index.queryDrivers({ signalId: "y_concat", left: 4, right: 4 });
  assert.deepEqual(middle.matches.map(({ endpoint }) => endpoint.nodeId), ["input:b_3_"]);
  const high = index.queryDrivers({ signalId: "y_slice", left: 3, right: 3 });
  assert.deepEqual(high.matches.map(({ endpoint }) => endpoint.nodeId), ["input:a_7_"]);

  const [replication] = graph.signalConnections.wiring;
  assert.equal(replication.lhs.signalId, "y_rep");
  assert.equal(replication.rhs.width, 24);
  assert.equal(replication.rhs.count, 3);
  assert.deepEqual(module, before);
});

test("large identity aliases stay compact and expose both ends without expanding any detail", async () => {
  const source = await fixture("09_huge_width.v");
  for (const [width, input] of [[65536, source], [65537, source.replaceAll("65535", "65536")]]) {
    const module = parse(input);
    const resolver = createModuleConnectionResolver(module);
    const graph = buildSchematicGraph(module);
    assert.equal(module.nets.length, 2);
    assert.equal(graph.nodes.length, 3);
    assert.equal(graph.edges.length, 2);
    assert.equal(resolver.getPortEndpoints(module.ports[0])[0].width, width);
    assert.equal(resolver.materializedBits, 0);
    assert.ok(graph.diagnostics.some(({ code, reason }) => code === "vector-width-limit" && reason === "bit-detail-budget"));
    const index = createSignalIntervalIndex(graph.signalConnections);
    for (const bit of [0, width - 1]) {
      const { matches, stats, partial } = index.queryDrivers({ signalId: "y", left: bit, right: bit });
      assert.equal(partial, false);
      assert.equal(stats.materializedBits, 0);
      assert.equal(matches[0].endpoint.nodeId, "input:a");
      assert.equal(matches[0].source.left, width - 1 - bit);
    }
  }
});

test("only the overlapping portion of vector drivers becomes ambiguous", () => {
  const source = (last) => `module t(input [5:0] a,input [3:0] b,output [7:0] y);
      OP_BUF h (.A(a),.Y(y[7:${last}]));
      OP_BUF l (.A(b),.Y(y[3:0]));
    endmodule`;
  const separated = buildSchematicGraph(parse(source(4)));
  assert.deepEqual(separated.signalConnections.conflicts, []);
  const graph = buildSchematicGraph(parse(source(2)));
  assert.deepEqual(graph.signalConnections.conflicts, [{ signalId: "y", left: 2, right: 3, driverCount: 2 }]);
  const result = createSignalIntervalIndex(graph.signalConnections).queryDrivers({ signalId: "y", left: 7, right: 0 });
  assert.deepEqual(result.segments.map(({ left, right, driverCount }) => [left, right, driverCount]),
    [[7, 4, 1], [3, 2, 2], [1, 0, 1]]);
});

test("parameterized instances expose independent formal widths and child occurrence graph ranges", () => {
  const design = parseVerilog(`
    module child #(parameter W=4, localparam HI=W-1)(input [HI:0] a, output [HI:0] y);
      assign y=a;
    endmodule
    module top(input [15:0] a, output [15:0] x,y);
      child #(.W(8)) short (.a(a),.y(x));
      child #(16) wide (.a(a),.y(y));
    endmodule`);
  const [child, top] = design.modules;
  const before = structuredClone(design);
  const graph = buildSchematicGraph(top, { moduleLibrary: design.modules });
  const formal = (id) => graph.nodes.find((node) => node.id === id).portDescriptors.map((pin) => [pin.formalWidth, pin.actualWidth]);
  assert.deepEqual(formal("cell:short"), [[8, 16], [8, 16]]);
  assert.deepEqual(formal("cell:wide"), [[16, 16], [16, 16]]);
  for (const [instance, width] of [["short", 8], ["wide", 16]]) {
    const viewed = buildSchematicGraph(child, {
      moduleLibrary: design.modules, occurrenceRootModuleName: "top", occurrencePath: [instance]
    });
    assert.equal(viewed.nodes.find((node) => node.id === "port:a" || node.id === "input:a").ref.range.width, width);
  }
  const invalid = buildSchematicGraph(child, {
    moduleLibrary: design.modules, occurrenceRootModuleName: "top", occurrencePath: ["unknown"]
  });
  assert.ok(invalid.diagnostics.some(({ code }) => code === "parameter-occurrence-unresolved"));
  assert.deepEqual(design, before);
});

test("replicated outputs and constants do not register false writable drivers", () => {
  const graph = buildSchematicGraph(parse(`module t(input [1:0] a,output y);
    OP_BUF b (.A(a),.Y({2{y}})); OP_BUF c (.A(a),.Y(1'b1));
  endmodule`));
  assert.deepEqual(graph.diagnostics.filter(({ code }) => code === "invalid-output-connection")
    .map(({ instance, pin }) => [instance, pin]), [["b", "Y"], ["c", "Y"]]);
  assert.ok(graph.edges.every(({ source }) => source !== "cell:b" && source !== "cell:c"));
});
