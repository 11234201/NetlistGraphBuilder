import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { createModuleConnectionResolver } from "../../src/netlist/connection_resolver.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { createSignalIntervalIndex } from "../../src/netlist/signal_interval_index.js";
import { readSignalLiteralBit } from "../../src/netlist/signal_literal.js";
import { createModuleConnectivityTemplate } from "../../src/domains/netlist/hierarchy_connectivity.js";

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

test("an over-budget concatenation keeps independent scalar and whole-bus assignments connected", () => {
  const module = parse("module t(input a,input [4095:0] b,output x,output [4095:0] y); assign {x,y}={a,b}; endmodule");
  const before = structuredClone(module), resolver = createModuleConnectionResolver(module);
  assert.deepEqual(resolver.getAssignEndpoints(module.assigns[0]).map(({ lhs, rhs, unresolved }) =>
    [lhs.name, rhs.name, Boolean(unresolved)]), [["x", "a", false], ["y", "b", false]]);
  assert.equal(resolver.materializedBits, 0);
  const graph = buildSchematicGraph(module);
  assert.ok(graph.edges.some(edge => edge.source === "input:a" && edge.net === "a"));
  assert.ok(graph.edges.some(edge => edge.target === "output:x" && edge.net === "x"));
  assert.ok(graph.edges.some(edge => edge.source === "input:b" && edge.net === "b"));
  assert.ok(graph.edges.some(edge => edge.target === "output:y" && edge.net === "y"));
  assert.ok(!graph.nodes.some(node => node.kind === "implicit"));
  assert.ok(!graph.diagnostics.some(item => item.reason === "assign-width-unresolved"));
  const template = createModuleConnectivityTemplate(module);
  assert.ok(template.connections.get("x")?.drivers.some(endpoint => endpoint.kind === "assign" && endpoint.aliasNet === "a"));
  assert.ok(template.connections.get("y")?.drivers.some(endpoint => endpoint.kind === "assign" && endpoint.aliasNet === "b"));
  assert.deepEqual(module, before);
});

test("an unrepresentable wide slice stays partial without erasing a neighboring scalar alias", () => {
  const module = parse("module t(input a,input [4095:0] b,output x,output [4095:0] y); assign {x,y[4095:1]}={a,b[4095:1]}; endmodule");
  const resolver = createModuleConnectionResolver(module), lanes = resolver.getAssignEndpoints(module.assigns[0]);
  assert.deepEqual(lanes.map(({ lhs, rhs, unresolved }) => [lhs.name, rhs.name, Boolean(unresolved)]),
    [["x", "a", false], ["concatenation", "concatenation", true]]);
  const graph = buildSchematicGraph(module);
  assert.ok(graph.edges.some(edge => edge.source === "input:a" && edge.net === "a"));
  assert.ok(graph.edges.some(edge => edge.target === "output:x" && edge.net === "x"));
  assert.ok(!graph.edges.some(edge => edge.source === "input:b" && edge.net === "b"));
  assert.ok(graph.diagnostics.some(item => item.code === "vector-width-limit" && item.reason === "bit-detail-budget" &&
    item.operation === "netlist.connections.resolve" && item.moduleName === "t" && item.span.line));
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

test("parameter connections retain resolved width, signedness and bounded literal storage", () => {
  const module = parse(`module t #(parameter [7:0] MASK=8'hff,
    parameter signed [63:0] NEG=-1, parameter [63:0] WIDE=64'd4294967296,
    parameter signed [999999:0] HUGE=-1)(output [7:0] y);
    OP_ADD u(.A(MASK),.B(MASK),.Y(y));
    CUSTOM v(.A(NEG),.B(WIDE),.C(HUGE)); endmodule`);
  const before = structuredClone(module), resolver = createModuleConnectionResolver(module);
  const pins = module.cells.flatMap(cell => cell.pins);
  const [mask, negative, wide, huge] = [pins[0], pins[3], pins[4], pins[5]].map(pin => resolver.getPinSequence(pin));
  assert.deepEqual([mask.width, mask.signed], [8, false]);
  assert.deepEqual([negative.width, negative.signed], [64, true]);
  assert.equal(readSignalLiteralBit(negative, 0), "1");
  assert.equal(readSignalLiteralBit(negative, 63), "1");
  assert.deepEqual([wide.width, wide.signed, wide.reason], [64, false, undefined]);
  assert.equal(readSignalLiteralBit(wide, 31), "1");
  assert.equal(readSignalLiteralBit(wide, 63), "0");
  assert.equal(huge.width, 1000000);
  assert.ok(huge.digits.length < 64);
  assert.equal(readSignalLiteralBit(huge, 0), "1");
  const graph = buildSchematicGraph(module);
  const operator = graph.nodes.find(node => node.ref?.instance === "u").operatorInfo;
  assert.equal(operator.interfaceStatus, "verified");
  assert.deepEqual(operator.ports.map(port => port.actualWidth), [8, 8, 8]);
  assert.deepEqual(module, before);
});

test("an unresolved typed parameter remains a scoped partial connection", () => {
  const module = parse("module t #(parameter [7:0] MASK=1/0)(output [7:0] y); OP_BUF u(.A(MASK),.Y(y)); endmodule");
  const resolver = createModuleConnectionResolver(module);
  assert.equal(resolver.getPinSequence(module.cells[0].pins[0]).reason, "unknown-parameter-value");
  assert.equal(resolver.getPinWidth(module.cells[0].pins[0]), null);
  assert.ok(resolver.getPinEndpoints(module.cells[0].pins[0]).every(endpoint => endpoint.unresolved));
  const diagnostic = resolver.diagnostics.find(entry => entry.code === "parameter-division-by-zero");
  assert.equal(diagnostic.operation, "netlist.parameters.evaluate");
  assert.equal(diagnostic.moduleName, "t");
  assert.equal(diagnostic.parameter, "MASK");
  assert.ok(diagnostic.span.line);
});

test("selected parameters remain constants with declared indices and unsigned selection semantics", () => {
  const module = parse(String.raw`module t #(
    parameter signed [7:4] P=4'b1010, parameter [0:3] Q=4'b1010,
    parameter [-1:-4] N=4'b1010, parameter [3:0] \P[0] =4'b0110
  )(output [5:0] y);
    CUSTOM u(.A(P[7:6]),.B(P[5+:2]),.C(P[4]),.D(Q[0:1]),.E(Q[1+:2]),
      .F(N[-1:-2]),.G(P[7:4]),.H(\P[0] [2:1]),.I(\P ));
    assign y[5:0]=P[7:6];
  endmodule`);
  const before = structuredClone(module), resolver = createModuleConnectionResolver(module);
  const sequences = module.cells[0].pins.map(pin => resolver.getPinSequence(pin));
  const bits = sequence => Array.from({ length: sequence.width }, (_, index) => readSignalLiteralBit(sequence, index)).join("");
  assert.deepEqual(sequences.map(bits), ["10", "01", "0", "10", "01", "10", "1010", "11", "1010"]);
  assert.ok(sequences.every(sequence => sequence.kind === "literal"));
  assert.ok(sequences.slice(0, -1).every(sequence => sequence.signed === false));
  assert.equal(sequences.at(-1).signed, true);
  assert.deepEqual(resolver.getAssignEndpoints(module.assigns[0]).map(({ rhs }) => rhs.name),
    ["1'b0", "1'b0", "1'b0", "1'b0", "1'b1", "1'b0"]);
  const graph = buildSchematicGraph(module);
  assert.ok(!graph.nodes.some(node => node.kind === "implicit"));
  assert.ok(!graph.diagnostics.some(diagnostic => /implicit|unresolved/.test(diagnostic.code)));
  assert.deepEqual(module, before);
});

test("huge parameter selections retain finite literal storage and do not materialize bits", () => {
  const module = parse(`module t #(parameter signed [999999:0] NEG=-1)(output y);
    CUSTOM u(.A(NEG[999998:1]),.B(NEG[999999]),.C(NEG[999999:999990])); endmodule`);
  const resolver = createModuleConnectionResolver(module);
  const [wide, high, upper] = module.cells[0].pins.map(pin => resolver.getPinSequence(pin));
  assert.equal(wide.width, 999998);
  for (const sequence of [wide, high, upper]) {
    assert.equal(sequence.kind, "literal");
    assert.equal(sequence.signed, false);
    assert.ok(sequence.digits.length < 64);
    assert.equal(readSignalLiteralBit(sequence, 0), "1");
    assert.equal(readSignalLiteralBit(sequence, sequence.width - 1), "1");
  }
  assert.equal(resolver.getPinEndpoints(module.cells[0].pins[0]).length, 1);
  assert.equal(resolver.materializedBits, 0);
  assert.deepEqual(resolver.diagnostics, []);
});

test("unresolved and invalid parameter selections preserve scoped partial diagnostics", () => {
  const module = parse(`module t #(parameter [7:4] P=4'b1010, parameter [7:4] BAD=1/0)(output y);
    CUSTOM u(.A(P[3]),.B(P[6:7]),.C(BAD[7:6])); endmodule`);
  const resolver = createModuleConnectionResolver(module);
  for (const pin of module.cells[0].pins) assert.ok(resolver.getPinEndpoints(pin).every(endpoint => endpoint.unresolved));
  const invalid = resolver.diagnostics.find(diagnostic => diagnostic.code === "vector-range-invalid");
  assert.equal(invalid.operation, "netlist.connections.resolve");
  assert.equal(invalid.moduleName, "t");
  assert.equal(invalid.net, "P");
  assert.ok(invalid.span.line);
  const unknown = resolver.diagnostics.find(diagnostic => diagnostic.code === "parameter-division-by-zero");
  assert.equal(unknown.operation, "netlist.parameters.evaluate");
  assert.equal(unknown.parameter, "BAD");
  assert.equal(unknown.moduleName, "t");
  assert.ok(unknown.span.line);
  const count = resolver.diagnostics.length;
  for (const pin of module.cells[0].pins) resolver.getPinEndpoints(pin);
  assert.equal(resolver.diagnostics.length, count);
});
