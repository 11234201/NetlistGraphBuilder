import assert from "node:assert/strict";
import test from "node:test";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

function assertReserved(source, reserved) {
  const module = parseVerilog(source).modules[0];
  assert.ok(!module.nets.some(net => net.name === reserved), "fixture exercises a source name missing from declarations");
  const before = structuredClone(module);
  for (const connectionMode of ["bus", "bits"]) for (const showAliases of [false, true]) {
    const graph = buildWorkspaceGraph(module, { connectionMode, showAliases });
    const generated = graph.edges.filter(edge => edge.net.startsWith("@expression/"));
    assert.ok(generated.length, "fixture has a visible anonymous result");
    assert.ok(generated.every(edge => edge.label !== reserved), `${connectionMode}, show aliases ${showAliases}`);
  }
  assert.deepEqual(module, before);
}

test("anonymous expression nets reserve implicit and escaped operand names in the source", () => {
  assertReserved("module top(input a,b,output y); assign y=(a^b)&n1; endmodule", "n1");
  assertReserved(String.raw`module top(input a,b,output y); assign y=(a^b)&\n1 ; endmodule`, "n1");
});

test("an unlowered expression does not free its implicit source names for anonymous results", () => {
  assertReserved(`module top(input a,b,c,output y,z);
    assign y=(a^b)&c;
    assign z=unsupported(n1);
  endmodule`, "n1");
});

test("anonymous expression aliases reserve implicit names inside unlowered source pins", () => {
  assertReserved(`module top(input a,b,c,output y,z);
    assign y=(a^b)&c;
    BUFX1 tap(.A(unsupported(n1)),.Y(z));
  endmodule`, "n1");
});

test("a hierarchical reference reserves its full root rather than its last segment", () => {
  const module = parseVerilog(String.raw`module top(input a,b,output y);
    assign y=(a^b)&u.\n1 ;
  endmodule`).modules[0];
  const graph = buildWorkspaceGraph(module, { connectionMode: "bus" });
  assert.ok(graph.edges.some(edge => edge.net.startsWith("@expression/") && edge.label === "n1"));
  assert.ok(graph.edges.some(edge => edge.net === "u.n1" && edge.label !== "n1"));
});
