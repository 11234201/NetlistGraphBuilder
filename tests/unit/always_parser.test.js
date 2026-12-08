import assert from "node:assert/strict";
import test from "node:test";
import { readdir, readFile } from "node:fs/promises";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { createModule, ensureNet, ensurePort } from "../../src/netlist/model.js";
import { lowerAlwaysBlocks } from "../../src/netlist/always_graph.js";

const parseModule = (body) => parseVerilog(`module sample(input clk, rst, d, sel, output q);\n${body}\nendmodule`).modules[0];

test("the complete RTL fixture corpus preserves mixed structure and unsupported recovery", async () => {
  const fixtureDirectory = new URL("../fixtures/rtl_always/", import.meta.url);
  const files = (await readdir(fixtureDirectory)).filter((name) => name.endsWith(".v")).sort();
  assert.equal(files.length, 16);
  const parsed = new Map(); let moduleCount = 0;
  for (const file of files) {
    const design = parseVerilog(await readFile(new URL(file, fixtureDirectory), "utf8"));
    assert.equal(design.diagnostics.length, 0, file);
    assert.ok(design.modules.length > 0, file);
    moduleCount += design.modules.length; parsed.set(file, design.modules);
  }
  assert.equal(moduleCount, 23);
  assert.deepEqual(parsed.get("09_mixed_structural.v")[0].cells.map(({ instance }) => instance), ["u_before", "u_after"]);
  const recovery = parsed.get("10_unsupported_recovery.v");
  assert.deepEqual(recovery.map(({ name }) => name), ["unsupported_recovery", "surviving_module"]);
  assert.deepEqual(recovery[0].cells.map(({ instance }) => instance), ["surviving_cell"]);
  assert.equal(recovery[1].assigns.length, 1);
});

test("reg, logic and supply declarations preserve kind, range, signedness and initializers", () => {
  const module = parseModule(`parameter WIDTH=8;
reg signed [WIDTH-1:0] state, next;
logic unsigned [0:3] nibble;
supply0 [3:0] low;
supply1 high;
reg [3:0] init = 4'd0, spare;
reg \\literal[2] ;`);
  const nets = new Map(module.nets.map((net) => [net.name, net]));
  assert.equal(nets.get("state").declaredKind, "reg");
  assert.equal(nets.get("state").signed, true);
  assert.equal(nets.get("state").rangeExpression.left.kind, "binary");
  assert.deepEqual(nets.get("nibble").range, { msb: 0, lsb: 3, width: 4 });
  assert.equal(nets.get("nibble").declaredKind, "logic");
  assert.equal(nets.get("nibble").signed, false);
  assert.deepEqual([nets.get("low").declaredKind, nets.get("high").declaredKind], ["supply0", "supply1"]);
  assert.equal(nets.get("spare").range.width, 4);
  assert.equal(nets.get("literal[2]").escaped, true);
  assert.deepEqual(module.diagnostics.map(({ code }) => code), ["unsupported-inline-assignment"]);
  assert.equal(module.assigns.length, 0);
  assert.equal(module.cells.length, 0);
});

test("explicit variable declarations replace implicit nets while ports retain precedence", () => {
  const module = createModule("priority");
  ensureNet(module, "state"); ensureNet(module, "state", "state", "reg");
  ensurePort(module, "state"); ensureNet(module, "state", "state", "logic");
  assert.equal(module.nets[0].declaredKind, "port");
  const parsed = parseModule("BUF u(.A(state),.Y(q)); reg [7:0] state;");
  assert.equal(parsed.nets.find(({ name }) => name === "state").declaredKind, "reg");
  assert.equal(parsed.nets.find(({ name }) => name === "state").range.width, 8);
});

test("ANSI and non-ANSI output variables retain storage kind and redeclaration type evidence", () => {
  const designs = [
    `module sample(input clk, output reg signed [7:0] q); endmodule`,
    `module sample(clk,q); input clk; output q; reg signed [7:0] q; endmodule`,
    `module sample(clk,q); input clk; reg signed [7:0] q; output q; endmodule`
  ];
  for (const source of designs) {
    const module = parseVerilog(source).modules[0];
    const net = module.nets.find(({ name }) => name === "q");
    const port = module.ports.find(({ name }) => name === "q");
    assert.equal(net.declaredKind, "port");
    for (const entity of [port, net]) {
      assert.equal(entity.storageKind, "reg");
      assert.equal(entity.signed, true);
      assert.deepEqual(entity.range, { msb: 7, lsb: 0, width: 8 });
    }
  }
  const module = parseVerilog("module sample(output wire q, output logic r); endmodule").modules[0];
  assert.deepEqual(module.ports.map(({ storageKind }) => storageKind), ["wire", "logic"]);
});

test("ANSI inline initializers warn without creating ports or hardware from their expression", () => {
  const module = parseVerilog("module sample(output logic [1:0] q={1'b0,1'b1}, output y); endmodule").modules[0];
  assert.deepEqual(module.ports.map(({ name }) => name), ["q", "y"]);
  assert.deepEqual(module.diagnostics.map(({ code }) => code), ["unsupported-inline-assignment"]);
  assert.equal(module.assigns.length, 0);
  assert.equal(module.cells.length, 0);
});

test("unpacked arrays and multiple packed dimensions retain unsupported declaration evidence", () => {
  const module = parseVerilog(`module sample(output reg [7:0] port_mem[0:3]);
reg [7:0] memory[0:3], spaced [0:3], ordinary;
logic [1:0][3:0] packed_memory;
endmodule`).modules[0];
  assert.deepEqual(module.diagnostics.map(({ net }) => net), ["port_mem", "memory", "spaced", "packed_memory"]);
  for (const name of ["port_mem", "memory", "spaced", "packed_memory"]) assert.equal(module.nets.find((net) => net.name === name).unsupportedDeclaration, true);
  assert.equal(module.nets.some(({ name }) => name === "memory[0:3]"), false);
  assert.equal(module.nets.find(({ name }) => name === "ordinary").range.width, 8);
  assert.equal(module.nets.find(({ name }) => name === "packed_memory").packedDimensions.length, 2);
  assert.equal(module.ports[0].unsupportedDeclaration, true);
});

test("edge sensitivity and named if blocks preserve pure syntax and complete spans", () => {
  const module = parseModule(`always_ff @(posedge clk, negedge rst) begin : registers
  if (!rst) q <= 1'b0;
  else if (sel) q <= d;
  else q <= q;
end : registers
BUF after(.A(d),.Y(q));`);
  const block = module.alwaysBlocks[0];
  assert.equal(block.kind, "always_ff");
  assert.deepEqual(block.sensitivity.items.map(({ edge, signal }) => [edge, signal.name]), [["posedge", "clk"], ["negedge", "rst"]]);
  assert.equal(block.body.name, "registers");
  assert.equal(block.body.statements[0].condition.expression.operator, "!");
  assert.equal(block.body.statements[0].consequent.assignmentKind, "<=");
  assert.equal(block.body.statements[0].alternate.consequent.rhsConnection.name, "d");
  assert.deepEqual(block.span, { line: 2, column: 1, endLine: 6, endColumn: 16 });
  assert.equal(module.cells[0].instance, "after");
  assert.equal(module.assigns.length, 0);
  assert.equal(module.diagnostics.length, 0);
  assert.equal("clockEdge" in block, false);
});

test("star and implicit procedural controls retain if, case and assignment expression ASTs", () => {
  const module = parseModule(`always @(*) q = d;
always @* if (sel) q = d; else q = rst;
always_comb begin
  case (sel)
    1'b0, 1'b1: q = d + rst;
    default: q = {d,rst};
  endcase
end
always_latch if (sel) q = d;`);
  assert.deepEqual(module.alwaysBlocks.map(({ sensitivity }) => sensitivity.kind), ["star", "star", "star", "star"]);
  const statement = module.alwaysBlocks[2].body.statements[0];
  assert.equal(statement.kind, "case");
  assert.deepEqual(statement.items[0].labels.map(({ name }) => name), ["1'b0", "1'b1"]);
  assert.equal(statement.items[0].body.rhsConnection.expression.operator, "+");
  assert.equal(statement.items[1].default, true);
  assert.equal(statement.items[1].body.rhsConnection.kind, "concat");
  assert.equal(module.diagnostics.length, 0);
});

test("procedural LHS selectors and escaped signal identities use shared connection syntax", () => {
  const module = parseModule(`reg [7:0] vector; reg \\vector[2] ;
always @(posedge clk) begin
  vector[3:0] <= {d,rst,sel,clk};
  \\vector[2]  <= d;
end`);
  const [slice, escaped] = module.alwaysBlocks[0].body.statements;
  assert.deepEqual(slice.lhsConnection.selector, { kind: "range", left: 3, right: 0 });
  assert.equal(escaped.lhsConnection.escapedRoot, true);
  assert.equal(escaped.lhsConnection.rootName, "vector[2]");
  assert.equal(slice.rhsConnection.items.length, 4);
});

test("unsupported loops and timing controls stay inside the owning always body", () => {
  const module = parseModule(`reg i;
always_comb begin
  for (i=0; i<4; i=i+1) begin if(d) q=d; else q=rst; end
  while(d) begin q=d; end
  repeat (3) q=d;
  #1 q=d;
  @(posedge clk) q=d;
  casez(sel) 1'b?: q=d; default:q=rst; endcase
end
BUF after(.A(d),.Y(q)); assign q = d;`);
  const statements = module.alwaysBlocks[0].body.statements;
  assert.deepEqual(statements.map(({ keyword }) => keyword), ["for", "while", "repeat", "#", "@", "casez"]);
  assert.ok(statements.every(({ kind }) => kind === "unsupported"));
  assert.deepEqual(module.cells.map(({ instance }) => instance), ["after"]);
  assert.equal(module.assigns.length, 1);
  assert.equal(module.diagnostics.length, 6);
  for (const diagnostic of module.diagnostics) {
    assert.equal(diagnostic.operation, "netlist.always.resolve");
    assert.equal(diagnostic.moduleName, "sample");
    assert.equal(diagnostic.partial, true);
    assert.equal(diagnostic.severity, "warning");
    assert.equal(diagnostic.code, "always-unsupported-statement");
    assert.ok(diagnostic.span.endLine >= diagnostic.span.line);
  }
});

test("initial, task, function and generate are balanced without importing local cells", () => {
  const module = parseModule(`initial begin : boot
  $display("end ; endtask"); if(d) begin q=d; end else q=rst;
end : boot
task automatic update;
  input a; begin BUF hidden(.A(a),.Y(q)); end
endtask
function f;
  input a; begin case(a) 0:f=0; default:f=1; endcase end
endfunction
generate if(1) begin : gen BUF ignored(.A(d),.Y(q)); end endgenerate
BUF after(.A(d),.Y(q));`);
  assert.deepEqual(module.cells.map(({ instance }) => instance), ["after"]);
  assert.equal(module.alwaysBlocks.length, 0);
  assert.equal(module.nets.some(({ name }) => name === "a"), false);
  assert.equal(module.diagnostics.length, 4);
});

test("dangling else binds to the closest if and skipped initial if keeps its else", () => {
  const module = parseModule(`initial if(d) begin q=d; end else begin q=rst; end
always_comb if(d) if(sel) q=d; else q=rst;
BUF after(.A(d),.Y(q));`);
  const body = module.alwaysBlocks[0].body;
  assert.equal(body.alternate, null);
  assert.equal(body.consequent.alternate.rhsConnection.name, "rst");
  assert.equal(module.cells[0].instance, "after");
});

test("malformed procedural syntax cannot consume the next module", () => {
  const design = parseVerilog(`module broken(input clk, d, output q);
always @(posedge clk) begin q <= d;
endmodule
module intact(input a, output y); BUF u(.A(a),.Y(y)); endmodule`);
  assert.deepEqual(design.modules.map(({ name }) => name), ["broken", "intact"]);
  assert.equal(design.modules[1].cells[0].instance, "u");
  assert.ok(design.modules[0].diagnostics.some(({ code }) => code === "always-unsupported-statement"));
  assert.equal(design.modules[0].alwaysBlocks[0].body.statements.at(-1).kind, "unsupported");
});

test("missing endmodule recovers at the next module without stalling", () => {
  const design = parseVerilog("module broken; always_comb begin q=d; end module intact(input a,output y); BUF u(.A(a),.Y(y)); endmodule");
  assert.deepEqual(design.modules.map(({ name }) => name), ["broken", "intact"]);
  assert.equal(design.modules[1].cells[0].instance, "u");
  assert.equal(design.modules[0].diagnostics.at(-1).code, "unterminated-module");
});

test("partial sensitivity syntax is associated with its owning block", () => {
  const module = parseModule("always @(posedge clk or) q <= d; always @(posedge clk) q <= d;");
  assert.deepEqual(module.alwaysBlocks.map(({ syntaxStatus }) => syntaxStatus), ["partial", "valid"]);
  assert.equal(module.diagnostics[0].code, "always-unsupported-sensitivity");
});

test("invalid named block labels are partial syntax without consuming following structure", () => {
  for (const body of [
    "begin : first q <= d; end : second",
    "begin : ; q <= d; end",
    "begin q <= d; end : orphan",
    "begin : first q <= d; end : ;",
    "begin : 123 q <= d; end"
  ]) {
    const module = parseModule(`always @(posedge clk) ${body}\nBUF after(.A(d),.Y(q));`);
    assert.equal(module.alwaysBlocks[0].syntaxStatus, "partial", body);
    assert.deepEqual(module.cells.map(({ instance }) => instance), ["after"], body);
    assert.ok(module.diagnostics.some(({ code }) => code === "always-unsupported-statement"), body);
    for (const diagnostic of module.diagnostics) {
      assert.equal(diagnostic.operation, "netlist.always.resolve");
      assert.equal(diagnostic.moduleName, "sample");
      assert.equal(diagnostic.partial, true);
      assert.equal(diagnostic.severity, "warning");
      assert.ok(diagnostic.span?.line && diagnostic.span?.column);
    }
  }
});

test("a case default without a colon is partial and cannot become combinational logic", () => {
  for (const item of ["default y=1;", "default"]) {
    const design = parseVerilog(`module sample(input a, output logic y);
always_comb case (a) ${item} endcase
BUF after(.A(a),.Y(y)); assign y = a;
endmodule
module intact(input a, output y); BUF next_cell(.A(a),.Y(y)); endmodule`);
    const [module, intact] = design.modules;
    assert.equal(module.alwaysBlocks[0].syntaxStatus, "partial", item);
    assert.equal(module.alwaysBlocks[0].body.items[0].body.kind, "unsupported", item);
    assert.deepEqual(module.cells.map(({ instance }) => instance), ["after"], item);
    assert.equal(module.assigns.length, 1, item);
    assert.deepEqual(intact.cells.map(({ instance }) => instance), ["next_cell"], item);
    const diagnostic = module.diagnostics.find(({ code }) => code === "always-unsupported-statement");
    assert.equal(diagnostic.operation, "netlist.always.resolve", item);
    assert.equal(diagnostic.partial, true, item);
    assert.ok(diagnostic.span?.line && diagnostic.span?.column, item);
    const lowered = lowerAlwaysBlocks(module);
    assert.equal(lowered.module.unsupportedAssigns?.length || 0, 0, item);
    assert.deepEqual(lowered.module.cells.map(({ instance }) => instance), ["after"], item);
  }
});

test("named blocks accept matching canonical labels and optional end labels", () => {
  const module = parseModule("always @(posedge clk) begin : block_name q <= d; end : \\block_name \nalways @(posedge clk) begin : optional_end q <= d; end");
  assert.deepEqual(module.alwaysBlocks.map(({ syntaxStatus }) => syntaxStatus), ["valid", "valid"]);
  assert.deepEqual(module.alwaysBlocks.map(({ body }) => body.name), ["block_name", "optional_end"]);
  assert.equal(module.diagnostics.length, 0);
});

test("non-ANSI unsupported array declarations retain rejection evidence on their port and net", () => {
  for (const declaration of ["reg [7:0] q[0:3];", "logic [1:0][3:0] q;"]) {
    const module = parseVerilog(`module memory_port(q); output q; ${declaration} endmodule`).modules[0];
    const net = module.nets.find(({ name }) => name === "q"), port = module.ports[0];
    assert.equal(net.unsupportedDeclaration, true);
    assert.equal(port.unsupportedDeclaration, true);
    assert.deepEqual(port.unpackedDimensions, net.unpackedDimensions);
    assert.deepEqual(port.packedDimensions, net.packedDimensions);
    assert.equal(port.direction, "output");
    assert.equal(module.diagnostics[0].code, "unsupported-declaration");
  }
});

test("missing semicolon does not become an apparently valid assignment", () => {
  const module = parseModule("always_comb begin q = d end BUF after(.A(d),.Y(q));");
  assert.equal(module.alwaysBlocks[0].body.statements[0].kind, "unsupported");
  assert.equal(module.cells[0].instance, "after");
});

test("malformed event control recovers at begin and preserves the following structural cell", () => {
  const module = parseModule("always @(posedge clk begin q <= d; end BUF after(.A(d),.Y(q));");
  assert.equal(module.cells[0].instance, "after");
  assert.ok(module.diagnostics.some(({ code }) => code === "always-unsupported-sensitivity"));
});

test("deep procedural syntax produces a bounded diagnostic and resumes after the whole block", () => {
  const module = parseModule(`always_comb ${"begin ".repeat(2000)}q=d; ${"end ".repeat(2000)} BUF after(.A(d),.Y(q));`);
  assert.equal(module.alwaysBlocks[0].body.kind, "unsupported");
  assert.equal(module.diagnostics.length, 1);
  assert.equal(module.diagnostics[0].code, "always-lowering-budget");
  assert.equal(module.diagnostics[0].partial, true);
  assert.equal(module.cells[0].instance, "after");
});

test("many procedural branches remain bounded and do not hide following structural statements", () => {
  const module = parseModule(`always_comb begin ${"q=d;".repeat(10005)} end BUF after(.A(d),.Y(q));`);
  assert.equal(module.alwaysBlocks[0].body.kind, "unsupported");
  assert.equal(module.diagnostics.at(-1).code, "always-lowering-budget");
  assert.equal(module.cells[0].instance, "after");
});
