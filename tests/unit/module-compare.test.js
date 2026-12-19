import assert from "node:assert/strict";
import test from "node:test";
import {
  alignModulePorts,
  analyzeGraphStats,
  compareModules,
  recommendModulePair
} from "../../src/analysis/moduleCompare.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { createConeGraph } from "../../src/analysis/graphCone.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const source = `module root(a,b,y); input a; input b; output y; wire n;
AND2 u0 (.A1(a),.A2(b),.Z(n)); BUF u1 (.A(n),.Z(y)); endmodule
module root_Flex(b,a,y,extra); input b; input a; output y; output extra;
NAND2 u2 (.A1(a),.A2(b),.ZN(y)); BUF u3 (.A(a),.Z(extra)); endmodule`;

test("module pairing recognizes unique delimited wrappers and rejects ambiguous peers", () => {
  const modules = parseVerilog(source).modules;
  assert.equal(recommendModulePair(modules, "root").name, "root_Flex");
  assert.equal(recommendModulePair(modules, "root_Flex").name, "root");

  const copyModules = parseVerilog(`
    module compare_block(input a, output y); BUF u0(.A(a),.Z(y)); endmodule
    module compare_block_cpy(input a, output y); BUF u0(.A(a),.Z(y)); endmodule
    module compare_block_cpy_loc(input a, output y); BUF u0(.A(a),.Z(y)); endmodule
    module ModA_copy(input a, output y); BUF u0(.A(a),.Z(y)); endmodule
    module ModA(input a, output y); BUF u0(.A(a),.Z(y)); endmodule
  `).modules;
  assert.equal(recommendModulePair(copyModules, "compare_block"), null);
  assert.equal(recommendModulePair(copyModules, "compare_block_cpy_loc"), null);
  assert.equal(recommendModulePair(copyModules, "ModA").name, "ModA_copy");

  const multiFileModules = [
    { name: "tc", originalName: "tc" },
    { name: "tc [post.v]", originalName: "tc" }
  ];
  assert.equal(recommendModulePair(multiFileModules, "tc").name, "tc [post.v]");
});

test("port alignment gives common ports stable order and marks unmatched ports", () => {
  const [left, right] = parseVerilog(source).modules;
  const ports = alignModulePorts(left, right);
  assert.deepEqual(ports.map((port) => port.name), ["a", "b", "extra", "y"]);
  assert.equal(ports.find((port) => port.name === "y").matched, true);
  assert.equal(ports.find((port) => port.name === "extra").matched, false);
});

test("compare analysis reports gate counts, depth, fanout and unmatched objects", () => {
  const [left, right] = parseVerilog(source).modules;
  const leftGraph = buildSchematicGraph(left);
  const rightGraph = buildSchematicGraph(right);
  const comparison = compareModules(left, right, leftGraph, rightGraph);

  assert.equal(comparison.left.cells, 2);
  assert.equal(comparison.right.cells, 2);
  assert.equal(comparison.left.logicDepth, 2);
  assert.equal(comparison.right.logicDepth, 1);
  assert.deepEqual(comparison.unmatchedPorts, ["extra"]);
  assert.ok(comparison.commonNets.includes("y"));
  assert.equal(comparison.delta.logicDepth, -1);
  assert.equal(analyzeGraphStats(leftGraph).maxFanout, 1);
});

test("max fanout counts outgoing edges per node, including repeated destinations and nets", () => {
  const nodes = [{ id: "a", kind: "input" }, { id: "b", kind: "cell" }, { id: "y", kind: "output" }];
  const edges = [
    { source: "a", target: "b", net: "x", targetPin: "A" },
    { source: "b", target: "y", net: "y" },
    { source: "a", target: "b", net: "x", targetPin: "B" },
    { source: "a", target: "y", net: "x" }
  ];
  assert.equal(analyzeGraphStats({ nodes: [], edges: [] }).maxFanout, 0);
  assert.equal(analyzeGraphStats({ nodes, edges: [] }).maxFanout, 0);
  assert.equal(analyzeGraphStats({ nodes, edges }).maxFanout, 3);
  assert.equal(analyzeGraphStats({ nodes: nodes.toReversed(), edges: edges.toReversed() }).maxFanout, 3);
});

test("Compare structural depth is unavailable for feedback independently of instance and graph order", () => {
  const cycle = ["INV n1(.A(q),.Y(p));", "INV n2(.A(p),.Y(q));"];
  const module = (name, gates) => `module ${name}(input x, output y); wire p, q, s;
    BUF keep(.A(x),.Y(y)); ${gates.join(" ")} BUF n3(.A(p),.Y(s)); endmodule`;
  const [left, right, straight] = parseVerilog([
    module("left", cycle), module("right", cycle.toReversed()),
    "module straight(input x,output y); BUF keep(.A(x),.Y(y)); endmodule"
  ].join("\n")).modules;
  const a = buildSchematicGraph(left), b = buildSchematicGraph(right), c = buildSchematicGraph(straight);
  for (const nodes of [a.nodes, a.nodes.toReversed()]) {
    for (const edges of [a.edges, a.edges.toReversed()]) {
      const pair = compareModules(left, right, { ...a, nodes, edges }, b);
      assert.equal(pair.left.logicDepth, null);
      assert.equal(pair.right.logicDepth, null);
      assert.equal(pair.delta.logicDepth, null);
      assert.equal(pair.left.maxFanout, 2);
      assert.equal(pair.delta.maxFanout, 0);
    }
  }
  assert.equal(compareModules(left, straight, a, c).delta.logicDepth, null);
  assert.equal(compareModules(straight, right, c, b).delta.logicDepth, null);
  assert.equal(analyzeGraphStats(c).logicDepth, 1);
});

test("Compare counts registers on acyclic paths and treats Q-to-D and combinational self loops as structural feedback", () => {
  const stats = body => {
    const [module] = parseVerilog(`module top(input clk,x,output y); wire q; ${body} BUF b(.A(q),.Y(y)); endmodule`).modules;
    return analyzeGraphStats(buildSchematicGraph(module));
  };
  assert.equal(stats("DFF r(.D(x),.CLK(clk),.Q(q));").logicDepth, 2);
  assert.equal(stats("DFF r(.D(q),.CLK(clk),.Q(q));").logicDepth, null);
  assert.equal(stats("INV i(.A(q),.Y(q));").logicDepth, null);
});

test("escaped hierarchical output cone resolves through the graph node reference", () => {
  const design = parseVerilog(`module \\root (\\bus_view/input , \\bus_view/output );
    input \\bus_view/input ; output \\bus_view/output ;
    BUF u0 (.A(\\bus_view/input ), .Z(\\bus_view/output )); endmodule`);
  const graph = buildSchematicGraph(design.modules[0]);
  const outputName = "bus_view/output";
  const outputNode = graph.nodes.find((node) => node.kind === "output" && node.ref?.name === outputName);
  const cone = createConeGraph(graph, outputNode?.id, { direction: "fanin", maxDepth: 3 });

  assert.ok(outputNode);
  assert.notEqual(outputNode.id, `output:${outputName}`);
  assert.equal(cone.nodes.some((node) => node.id === outputNode.id), true);
  assert.equal(cone.nodes.some((node) => node.id === "cell:u0"), true);
});

// Independent naming examples: no engine-specific prefix or suffix vocabulary.
test("module recommendations preserve case and do not depend on module order", () => {
  const pair = [{ name: "Core" }, { name: "release_Core_candidate" }, { name: "core" }, { name: "OtherCore" }];
  assert.equal(recommendModulePair(pair, "Core")?.name, "release_Core_candidate");
  assert.equal(recommendModulePair(pair.toReversed(), "Core")?.name, "release_Core_candidate");
  assert.equal(recommendModulePair(pair, "core"), null);
  assert.equal(recommendModulePair(pair, "OtherCore"), null);
  const duplicate = [...pair, { name: "Core_edition" }];
  assert.equal(recommendModulePair(duplicate, "Core"), null);
  const exact = [{ name: "Core [a.v]", originalName: "Core" },
    { name: "Core [b.v]", originalName: "Core" }, { name: "release_Core" }];
  assert.equal(recommendModulePair(exact, exact[0].name), exact[1]);
  assert.equal(recommendModulePair([...exact, { name: "Core [c.v]", originalName: "Core" }], exact[0].name), null);
});
