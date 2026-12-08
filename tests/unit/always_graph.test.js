import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { createModuleConnectionResolver } from "../../src/netlist/connection_resolver.js";
import { lowerAlwaysBlocks, ALWAYS_LOWERING_LIMITS, ALWAYS_SEMANTICS_VERSION } from "../../src/netlist/always_graph.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";

const parse = (body, header = "input clk, rst_n, en, input [7:0] d, output reg [7:0] q") =>
  parseVerilog(`module sample(${header});\n${body}\nendmodule`).modules[0];
const lower = (body, header) => lowerAlwaysBlocks(parse(body, header));
const property = (cell, name) => cell.expressionOperator.properties[name]?.value;
const pin = (cell, name) => cell.pins.find((entry) => entry.pin === name)?.connection;
const expression = (connection) => connection?.expression || connection;
const failures = (result) => result.diagnostics.filter((entry) => entry.operation === "netlist.always.resolve");
const projection = (result) => result.module.cells.map((cell) => ({ instance: cell.instance,
  properties: cell.expressionOperator.properties,
  pins: cell.pins.map(({ pin: name, connection }) => ({ name, connection: JSON.parse(JSON.stringify(connection,
    (key, value) => ["span", "displayName", "rootDisplayName", "text"].includes(key) && key !== "text" ? undefined : value)) })) }));

function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}

test("edge lowering is immutable, repeatable and uses a single vector DFF", () => {
  const module = parse("always_ff @(posedge clk) q <= d;");
  const before = JSON.stringify(module); freeze(module);
  const result = lowerAlwaysBlocks(module), cell = result.module.cells[0];
  assert.equal(ALWAYS_SEMANTICS_VERSION, 4);
  assert.equal(JSON.stringify(module), before);
  assert.deepEqual(lowerAlwaysBlocks(module), result);
  assert.equal(result.module.cells.length, 1);
  assert.equal(cell.expressionOperator.family, "DFF");
  assert.equal(cell.origin, "always");
  assert.equal(cell.expressionOperator.origin, "expression");
  assert.equal(cell.expressionOperator.source.kind, "always");
  assert.equal(cell.expressionOperator.source.alwaysKind, "always_ff");
  assert.equal(property(cell, "clockEdge"), "rising");
  assert.equal(cell.expressionOperator.ports.find(({ name }) => name === "D").formalWidth, 8);
  assert.equal(cell.expressionOperator.ports.find(({ name }) => name === "Q").formalWidth, 8);
  assert.deepEqual(failures(result), []);
});

test("legacy structural modules without an explicit nets collection retain the no-process fast path", () => {
  const module = { name: "legacy", ports: [], cells: [], assigns: [] };
  assert.equal(lowerAlwaysBlocks(module), null);
  assert.deepEqual(module, { name: "legacy", ports: [], cells: [], assigns: [] });
});

test("DFF data width evidence reuses integral expression analysis", () => {
  const result = lower("always @(posedge clk) q <= a * b;", "input clk, input [7:0] a,b, output reg [15:0] q");
  const data = result.module.cells[0].expressionOperator.ports.find(({ name }) => name === "D");
  assert.equal(data.selfWidth, 8);
  assert.equal(data.evaluationWidth, 16);
  assert.equal(data.connectionWidth, 16);
  assert.equal(expression(pin(result.module.cells[0], "D")).operator, "*");
  assert.deepEqual(failures(result), []);
});

test("asynchronous low reset predicates resolve through canonical scalar identity", () => {
  for (const predicate of ["!rst_n", "~rst_n", "rst_n == 1'b0", "rst_n != 1'b1", "1'b0 == rst_n"]) {
    const result = lower(`always @(posedge clk or negedge rst_n) if (${predicate}) q <= 8'hA5; else q <= d;`);
    assert.equal(result.module.cells.length, 1, `${predicate}: ${JSON.stringify(failures(result))}`);
    const cell = result.module.cells[0];
    assert.equal(property(cell, "resetKind"), "async");
    assert.equal(property(cell, "resetPolarity"), "active-low");
    assert.equal(property(cell, "resetValue"), "8'hA5");
    assert.equal(pin(cell, "ARST").rootName, "rst_n");
    assert.equal(expression(pin(cell, "D")).rootName, "d");
  }
});

test("event order and comma/or spelling do not choose a different clock or ID", () => {
  const variants = ["posedge clk or negedge rst_n", "negedge rst_n or posedge clk", "negedge rst_n, posedge clk"];
  const outputs = variants.map((events) => lower(`always @(${events}) if (!rst_n) q <= 0; else q <= d;`));
  assert.deepEqual(outputs.map((result) => result.module.cells.length), [1, 1, 1]);
  assert.deepEqual(projection(outputs[0]), projection(outputs[1]));
  assert.deepEqual(projection(outputs[0]), projection(outputs[2]));
});

test("falling clocks and synchronous reset carry explicit evidence", () => {
  const cell = lower("always @(negedge clk) if (!rst_n) q <= 0; else q <= d;").module.cells[0];
  assert.equal(property(cell, "clockEdge"), "falling");
  assert.equal(property(cell, "resetKind"), "sync");
  assert.equal(property(cell, "resetPolarity"), "active-low");
  assert.equal(pin(cell, "SRST").rootName, "rst_n");
  assert.equal(pin(cell, "ARST"), undefined);
});

test("reset-over-enable and outer enable preserve their different priorities", () => {
  const resetFirst = lower("always @(posedge clk) if (!rst_n) q <= 0; else if (en) q <= d;").module.cells[0];
  assert.equal(property(resetFirst, "resetKind"), "sync");
  assert.equal(property(resetFirst, "enablePolarity"), "active-high");
  assert.equal(property(resetFirst, "controlPriority"), "reset-over-enable");
  assert.equal(expression(pin(resetFirst, "D")).rootName, "d");
  const enableFirst = lower("always @(posedge clk) if (en) begin if (!rst_n) q <= 0; else q <= d; end").module.cells[0];
  assert.equal(pin(enableFirst, "SRST"), undefined);
  assert.equal(property(enableFirst, "enablePolarity"), "active-high");
  assert.equal(expression(pin(enableFirst, "D")).kind, "ternary");
});

test("implicit and explicit holds extract high and low enable pins", () => {
  for (const tail of ["", "else q <= q;"]) {
    const cell = lower(`always @(posedge clk) if (en) q <= d; ${tail}`).module.cells[0];
    assert.equal(property(cell, "enablePolarity"), "active-high");
    assert.equal(pin(cell, "EN").rootName, "en");
    assert.equal(expression(pin(cell, "D")).rootName, "d");
  }
  const low = lower("always @(posedge clk) if (en) q <= q; else q <= d;").module.cells[0];
  assert.equal(property(low, "enablePolarity"), "active-low");
});

test("reset-only and unconditional hold processes retain their register driver", () => {
  const asyncCell = lower("always @(posedge clk or negedge rst_n) if (!rst_n) q <= 0;").module.cells[0];
  assert.equal(property(asyncCell, "resetKind"), "async");
  assert.equal(expression(pin(asyncCell, "D")).rootName, "q");
  const holdCell = lower("always @(posedge clk) q <= q;").module.cells[0];
  assert.equal(expression(pin(holdCell, "D")).rootName, "q");
});

test("equal asynchronous branches retain reset evidence for every target", () => {
  const single = lower("always @(posedge clk or negedge rst_n) if (!rst_n) q <= 0; else q <= 0;");
  assert.equal(single.module.cells.length, 1);
  assert.equal(property(single.module.cells[0], "resetKind"), "async");
  const multi = lower("always @(posedge clk or negedge rst_n) if (!rst_n) begin q <= 0; r <= 0; end else begin q <= 0; r <= d; end",
    "input clk,rst_n, input [7:0] d, output reg [7:0] q,r");
  assert.equal(multi.module.cells.length, 2);
  assert.ok(multi.module.cells.every((cell) => property(cell, "resetKind") === "async"));
});

test("D port signedness belongs to the expression while formal signedness belongs to storage", () => {
  const cell = lower("always @(posedge clk) q <= d;", "input clk, input [7:0] d, output reg signed [7:0] q").module.cells[0];
  const data = cell.expressionOperator.ports.find(({ name }) => name === "D");
  assert.equal(data.signed, false); assert.equal(data.actualSigned, false); assert.equal(data.formalSigned, true);
  assert.equal(cell.expressionOperator.ports.find(({ name }) => name === "Q").signed, true);
});

test("reset values retain literal evidence and the actual register-width conversion", () => {
  const cell = lower("always @(posedge clk or negedge rst_n) if (!rst_n) q <= 8'hA5; else q <= d;",
    "input clk,rst_n, input [3:0] d, output reg [3:0] q").module.cells[0];
  assert.equal(property(cell, "resetValue"), "8'hA5");
  const context = property(cell, "resetValueContext");
  assert.equal(context.selfWidth, 8); assert.equal(context.connectionWidth, 4);
  assert.ok(context.conversions.some((conversion) => conversion.toWidth === 4));
});

test("complex enable conditions are reduced to one boolean rather than wiring a vector to EN", () => {
  const cell = lower("always @(posedge clk) if (d) q <= q + 8'd1;").module.cells[0];
  const enable = expression(pin(cell, "EN"));
  assert.equal(enable.kind, "unary");
  assert.equal(enable.operator, "!");
  assert.equal(enable.value.operator, "!");
  assert.equal(property(cell, "enablePolarity"), "active-high");
  assert.equal(cell.expressionOperator.ports.find(({ name }) => name === "EN").formalWidth, 1);
});

test("case and if next-state decisions retain the shared expression syntax", () => {
  const result = lower("always @(posedge clk) case (sel) 2'd0: q <= d + 8'd1; 2'd1,2'd2: q <= d - 8'd1; default: q <= ~d; endcase",
    "input clk, input [1:0] sel, input [7:0] d, output reg [7:0] q");
  const value = expression(pin(result.module.cells[0], "D"));
  assert.equal(value.kind, "ternary");
  assert.equal(value.condition.operator, "===");
  assert.equal(value.thenValue.operator, "+");
  assert.equal(value.elseValue.condition.operator, "||");
  assert.deepEqual(failures(result), []);
});

test("nonblocking overwrite keeps last-assignment priority and reads previous state", () => {
  const result = lower("always @(posedge clk) begin q <= d; if (en) q <= q + 8'd1; end");
  const value = expression(pin(result.module.cells[0], "D"));
  assert.equal(value.kind, "ternary");
  assert.equal(value.thenValue.left.rootName, "q");
  assert.equal(value.elseValue.rootName, "d");
});

test("ascending and descending disjoint slices produce vector registers with exact target intervals", () => {
  for (const [range, first, second] of [["7:0", "7:4", "3:0"], ["0:7", "0:3", "4:7"]]) {
    const module = parse(`always @(posedge clk) begin q[${first}] <= d[${first}]; q[${second}] <= d[${second}]; end`,
      `input clk, input [${range}] d, output reg [${range}] q`);
    const result = lowerAlwaysBlocks(module), resolver = createModuleConnectionResolver(result.module);
    assert.equal(result.module.cells.length, 2);
    assert.deepEqual(result.module.cells.map((cell) => resolver.getExpressionSequence(pin(cell, "Q")).width), [4, 4]);
    assert.deepEqual(result.module.cells.map((cell) => resolver.getExpressionSequence(pin(cell, "Q")).left).sort((a, b) => a - b),
      [Number(first.split(":")[0]), Number(second.split(":")[0])].sort((a, b) => a - b));
  }
  const bit = lower("always @(posedge clk) q[3] <= d[5];").module.cells[0];
  assert.equal(bit.expressionOperator.ports.find(({ name }) => name === "Q").formalWidth, 1);
});

test("parameterized constant Q slices remain writable through the real graph expression boundary", () => {
  for (const selection of ["W-1:0", "3:0"]) {
    const module = parseVerilog(`module sample #(parameter W=4)(input clk, input[7:0] d, output reg[7:0] q);
      always @(posedge clk) q[${selection}] <= d[${selection}]; endmodule`).modules[0];
    const graph = buildSchematicGraph(module);
    assert.ok(!graph.diagnostics.some(({ code }) => ["invalid-output-connection", "unsupported-pin-expression"].includes(code)));
    const register = graph.nodes.find(({ operatorInfo }) => operatorInfo?.family === "DFF");
    assert.ok(register);
    assert.ok(graph.edges.some(({ source }) => source === register.id));
  }
});

test("declaration/block order and independent assignments cannot change target identities", () => {
  const header = "input clk, en, input [7:0] a,b, output reg [7:0] q,r";
  const first = lower("always @(posedge clk) begin q <= a; r <= b; end", header);
  const reordered = lower("always @(posedge clk) begin r <= b; q <= a; end", header);
  assert.deepEqual(projection(first), projection(reordered));
  const split = lower("always @(posedge clk) r <= b; always @(posedge clk) q <= a;", header);
  assert.deepEqual(projection(first), projection(split));
  const module = parse("always @(posedge clk) q <= a; always @(posedge clk) r <= b;", header);
  const baseline = lowerAlwaysBlocks(module);
  module.nets.reverse(); module.ports.reverse(); module.alwaysBlocks.reverse();
  assert.deepEqual(projection(baseline), projection(lowerAlwaysBlocks(module)));
});

test("duplicate drivers retain a deterministic multiset rather than overwriting a register", () => {
  const module = parse("always @(posedge clk) q <= d; always @(posedge clk) q <= d; always @(negedge clk) q <= d;");
  const before = lowerAlwaysBlocks(module);
  assert.equal(before.module.cells.length, 3);
  assert.equal(new Set(before.module.cells.map(({ instance }) => instance)).size, 3);
  assert.equal(before.module.cells.filter((cell) => cell.expressionOperator.source.ambiguousOccurrence).length, 2);
  module.alwaysBlocks.reverse();
  assert.deepEqual(projection(before), projection(lowerAlwaysBlocks(module)));
});

test("supply fills are width-aware derived wiring and do not initialize reg declarations", () => {
  const module = parse("supply0 [7:0] zero; supply1 [7:0] ones; reg [7:0] local = 8'hA5;");
  const before = JSON.stringify(module), result = lowerAlwaysBlocks(module);
  assert.equal(result.module.cells.length, 0);
  assert.equal(result.module.assigns.length, 2);
  assert.deepEqual(result.module.assigns.map(({ rhs }) => rhs).sort(), ["'0", "'1"]);
  const resolver = createModuleConnectionResolver(result.module);
  assert.deepEqual(result.module.assigns.map((assign) => resolver.getExpressionSequence(assign.lhsConnection).width), [8, 8]);
  assert.equal(JSON.stringify(module), before);
  assert.ok(module.diagnostics.some(({ code }) => code === "unsupported-inline-assignment"));
  assert.equal(lowerAlwaysBlocks(parse("")), null);
});

test("unsupported sensitivities are rejected before producing a register", () => {
  const variants = [
    ["always @(posedge clk) q <= d;", "input [3:0] clk, input [7:0] d, output reg [7:0] q"],
    ["always @(posedge clk or posedge clk) q <= d;"],
    ["always @(posedge clk or posedge en) q <= d;"],
    ["always @(posedge clk or negedge rst_n or posedge en) if (!rst_n) q <= 0; else q <= d;"],
    ["always @(clk) q <= d;"],
    ["always @(posedge (clk & en)) q <= d;"]
  ];
  for (const [body, header] of variants) {
    const result = lower(body, header);
    assert.equal(result.module.cells.length, 0, body);
    assert.ok(failures(result).some(({ code }) => code === "always-unsupported-sensitivity"), body);
  }
});

test("reset polarity mismatch and incomplete asynchronous target reset reject the whole block", () => {
  const mismatch = lower("always @(posedge clk or negedge rst_n) if (rst_n) q <= 0; else q <= d;");
  assert.equal(mismatch.module.cells.length, 0);
  assert.equal(failures(mismatch)[0].code, "always-reset-polarity-mismatch");
  const incomplete = lower("always @(posedge clk or negedge rst_n) if (!rst_n) q <= 0; else begin q <= d; r <= d; end",
    "input clk,rst_n, input [7:0] d, output reg [7:0] q,r");
  assert.equal(incomplete.module.cells.length, 0);
});

test("partial parser recovery retains the original diagnostic once and creates no hardware", () => {
  const module = parse("always @(posedge clk or) q <= d;");
  assert.equal(module.alwaysBlocks[0].syntaxStatus, "partial");
  const result = lowerAlwaysBlocks(module);
  assert.equal(result.module.cells.length, 0);
  assert.deepEqual(result.diagnostics, module.diagnostics);
});

test("wire, implicit output, memory and dynamic lvalues cannot masquerade as registers", () => {
  const variants = [
    ["always @(posedge clk) q <= d;", "input clk,d, output wire q"],
    ["always @(posedge clk) q <= d;", "input clk,d, output q"],
    ["reg [7:0] mem[0:3]; always @(posedge clk) mem[0] <= d;"],
    ["reg [7:0] mem[0:3]; always @(posedge clk) q <= mem[0];"],
    ["always @(posedge clk) q[en] <= d[0];"],
    ["always @(posedge clk) {q[3:0],q[7:4]} <= d;"],
    ["always @(posedge clk) begin q <= d; q[3:0] <= d[3:0]; end"]
  ];
  for (const [body, header] of variants) assert.equal(lower(body, header).module.cells.length, 0, body);
  const oldPort = parseVerilog("module sample(clk,d,q); input clk; input [7:0] d; output q; reg [7:0] q[0:3]; always @(posedge clk) q[0] <= d; endmodule").modules[0];
  assert.equal(lowerAlwaysBlocks(oldPort).module.cells.length, 0);
});

test("mixed assignments, delay expressions and a late invalid target leave no staged hardware", () => {
  const variants = [
    "always @(posedge clk) begin q <= d; q = d; end",
    "always @(posedge clk) q <= #1 d;",
    "always @(posedge clk) begin q <= d; missing <= d; end",
    "always @(posedge clk) begin q <= d; if (en) q <= $custom(d); end"
  ];
  for (const body of variants) {
    const result = lower(body);
    assert.equal(result.module.cells.length, 0, body);
    assert.equal(result.module.assigns.length, 0, body);
    assert.ok(failures(result).length > 0, body);
    for (const entry of failures(result)) {
      assert.equal(entry.severity, "warning"); assert.equal(entry.partial, true); assert.equal(entry.moduleName, "sample");
      assert.ok(entry.span?.line);
    }
  }
});

test("combinational blocks are derived wiring without an invented register", () => {
  const result = lower("always_comb q = d;");
  assert.equal(result.module.cells.length, 0);
  assert.equal(result.module.assigns.length, 0);
  assert.equal(result.module.unsupportedAssigns.length, 1);
  assert.equal(result.module.unsupportedAssigns[0].alwaysSource.alwaysKind, "always_comb");
  assert.deepEqual(failures(result), []);
});

test("block and module budgets are structured, atomic and independent of source prefix", () => {
  const module = parse("always @(posedge clk) q <= d;");
  module.alwaysBlocks = Array(ALWAYS_LOWERING_LIMITS.blocks + 1).fill(module.alwaysBlocks[0]);
  const result = lowerAlwaysBlocks(module);
  assert.equal(result.module.cells.length, 0);
  assert.equal(failures(result)[0].code, "always-lowering-budget");
  assert.equal(failures(result)[0].moduleBudget, true);
  const cyclic = parse("always @(posedge clk) q <= d;");
  cyclic.alwaysBlocks[0].body = { kind: "block", statements: [] };
  cyclic.alwaysBlocks[0].body.statements.push(cyclic.alwaysBlocks[0].body);
  assert.equal(lowerAlwaysBlocks(cyclic).module.cells.length, 0);
});

test("sequential reset and enable probes do not report signal data as unknown parameters", () => {
  const header = "input clk,en,other, input[7:0] d,e, output reg[7:0] q";
  for (const body of ["always @(posedge clk) if(en)q<=d;", "always @(posedge clk) if(en)q<=d;else q<=e;",
    "always @(posedge clk) if(en==other)q<=d;else q<=e;"]) {
    const graph = buildSchematicGraph(parse(body, header));
    assert.ok(graph.nodes.some(({ operatorInfo }) => operatorInfo?.family === "DFF"));
    assert.deepEqual(graph.diagnostics.filter(({ code }) => code.startsWith("parameter-")), [], body);
  }
});

test("a clocked block shares one stable atomic group and reserves every D/control operator", () => {
  const header = "input clk,en, input[3:0] a,b, output reg[3:0] q,r";
  const first = lower("always @(posedge clk) begin q<=a+b;r<=a-b;end", header);
  const reordered = lower("always @(posedge clk) begin r<=a-b;q<=a+b;end", header);
  const sources = first.module.cells.map(({ expressionOperator }) => expressionOperator.source);
  assert.equal(new Set(sources.map(({ groupId }) => groupId)).size, 1);
  assert.deepEqual(sources.map(({ operatorCount }) => operatorCount), [1, 1]);
  assert.deepEqual(first.module.cells.map(({ instance, expressionOperator }) => [instance, expressionOperator.source.groupId]),
    reordered.module.cells.map(({ instance, expressionOperator }) => [instance, expressionOperator.source.groupId]));
  const complex = lower("always @(posedge clk) if(a[0]&b[0])q<=a+b;", header).module.cells[0];
  assert.equal(complex.expressionOperator.source.operatorCount, 4); // ADD plus AND and boolean !! control.
});

test("synthetic sequential branches preserve assignment typing while explicit ternary RHS keeps language typing", () => {
  const header = "input clk,en, input signed[3:0] a, input[7:0] b, output reg[3:0] q";
  const source = parse("always @(posedge clk) if(en)q<=a>>>1;else q<=b;", header);
  const lowered = lowerAlwaysBlocks(source).module.cells[0], decision = expression(pin(lowered, "D"));
  assert.equal(decision.thenValue.kind, "assignment-context");
  assert.equal(decision.thenValue.width, 4);
  const graph = buildSchematicGraph(source), shift = graph.nodes.find(({ operatorInfo }) => operatorInfo?.family === "SSHR");
  assert.equal(shift.operatorInfo.evaluationWidth, 4);
  assert.equal(shift.operatorInfo.evaluationSigned, true);
  assert.deepEqual(graph.diagnostics, []);
  const explicit = parse("always @(posedge clk) q<=en?(a>>>1):b;", header);
  const explicitGraph = buildSchematicGraph(explicit), explicitShift = explicitGraph.nodes.find(({ operatorInfo }) => operatorInfo?.family === "SSHR");
  assert.equal(explicitShift.operatorInfo.evaluationWidth, 8);
  assert.equal(explicitShift.operatorInfo.evaluationSigned, false);
  assert.equal(lowerAlwaysBlocks(explicit).module.cells[0].expressionOperator.properties.enablePolarity, undefined);
});

test("constant reset expressions fold with the register assignment width", () => {
  const result = lower("always @(posedge clk or negedge rst_n) if(!rst_n)q<=8'd16*8'd16;else q<=d;",
    "input clk,rst_n, input[15:0] d, output reg[15:0] q");
  const cell = result.module.cells[0];
  assert.equal(property(cell, "resetValue"), "256");
  assert.equal(property(cell, "resetValueContext").evaluationWidth, 16);
  assert.equal(property(cell, "resetKind"), "async");
  assert.deepEqual(failures(result), []);
});

test("out-of-range scalar targets and scalar event selections never create hardware", () => {
  const header = "input clk,rst_n,d,output reg q";
  for (const body of ["always @(posedge clk)q[4]<=d;", "always @(posedge clk)q[4:0]<=d;",
    "always @(posedge clk[4])q<=d;", "always @(posedge clk or negedge rst_n[4])if(!rst_n[4])q<=0;else q<=d;"]) {
    const result = lower(body, header);
    assert.equal(result.module.cells.length, 0, body);
    assert.equal(failures(result).length, 1, body);
    assert.ok(["always-unsupported-statement", "always-unsupported-sensitivity"].includes(failures(result)[0].code));
  }
  const valid = lower("always @(posedge clk)q[0]<=d;", header);
  assert.equal(valid.module.cells.length, 1);
});
