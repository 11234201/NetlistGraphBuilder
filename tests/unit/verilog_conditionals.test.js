import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { logDesignDiagnostics } from "../../src/app/design_diagnostics.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { mergeNetlistSources } from "../../src/domains/netlist/design_merge.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const source = await readFile(new URL("../fixtures/multibit/child_y_conditional.v", import.meta.url), "utf8");

test("only the selected child declaration and body reach hierarchy and connected output bits", () => {
  const { model } = mergeNetlistSources([
    { name: "drive.v", text: source },
    { name: "read.v", text: source.replace("`define DRIVE_Y", "// no definition") }
  ]);
  assert.deepEqual(model.diagnostics, []);
  for (const drive of [true, false]) {
    const file = drive ? "drive.v" : "read.v";
    const local = name => model.modules.find(m => m.sourceFile === file && m.originalName === name);
    const child = local("module_a");
    const direction = drive ? "output" : "input";
    assert.deepEqual(child.ports.map(p => [p.name, p.direction, p.span.line]), [["y", direction, drive ? 10 : 12]]);
    assert.deepEqual(child.assigns.map(a => a.lhs), drive ? ["y"] : []);
    assert.equal(child.nets.some(n => n.name === "parity"), !drive);
    for (const connectionMode of ["bus", "bits"]) {
      const graph = buildWorkspaceGraph(local("top"), { moduleLibrary: model.modules, connectionMode });
      const a = graph.nodes.find(n => n.id === "cell:a");
      assert.equal(a.navigationTarget.id, child.name);
      assert.equal(a.pinDirections.y.direction, direction);
      const low = graph.edges.filter(e => e.target.startsWith("output:") && /^y\[[0-7]\]$/.test(e.net));
      assert.equal(low.length, 8);
      assert.ok(low.every(e => drive ? e.source === a.id : e.source.startsWith("implicit:")));
      assert.equal(graph.diagnostics.filter(d => d.moduleInput).length, drive ? 0 : 8);
    }
  }
});

test("nested branches respect active definitions, undef, elsif priority and original inline columns", () => {
  const header = "module ok(`ifdef OFF input `elsif ON output `else inout `endif [7:0] Y); endmodule";
  const text = [
    "`define ON 0", "`ifndef ON", "`define OFF", "`undef ON", "`else",
    "`ifdef ON", header, "`elsif ON", "module duplicate; endmodule", "`endif", "`endif",
    "`undef ON", "`ifndef ON", "module next; endmodule", "`endif"
  ].join("\r\n");
  const { modules, diagnostics } = parseVerilog(text);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(modules.map(m => m.name), ["ok", "next"]);
  const [port] = modules[0].ports;
  assert.equal(port.direction, "output");
  assert.deepEqual(port.span, { line: 7, column: header.indexOf("Y") + 1 });
});

test("strings, comments, escaped names, inactive attributes and multiline definitions cannot change branches", () => {
  const text = [
    "`define NAME1 \\path/*suffix ", "`define NAME2 \\path\"suffix ",
    "// `define GUARD", "/* `ifdef GUARD */", "`define UNUSED(x) \\", "  `define GUARD",
    "module ok(output \\x`ifdef );", "localparam MSG = \"`define GUARD\";",
    "`ifdef GUARD", "(* unused *) input fake;", "`else", "wire good;", "`endif", "endmodule"
  ].join("\n");
  const { modules, diagnostics } = parseVerilog(text);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(modules[0].ports.map(p => p.name), ["x`ifdef"]);
  assert.ok(modules[0].nets.some(n => n.name === "good"));
});

test("over-budget conditionals skip the group, including else, then recover the parent branch", () => {
  const text = "`ifndef NO\n".repeat(512) + "module hidden; endmodule\n`else\nmodule alternate; endmodule\n" +
    "`endif\n".repeat(511) + "module ok; endmodule\n`endif";
  const { modules, diagnostics } = parseVerilog(text);
  assert.deepEqual(modules.map(m => m.name), ["ok"]);
  assert.deepEqual(diagnostics.map(d => d.code), ["conditional-depth-limit"]);
});

test("only active includes warn, and undefineall clears the file-local macro set", () => {
  const { modules, diagnostics } = parseVerilog([
    "`define PICK(x) x", "`ifdef PICK", "module a; endmodule", "`else",
    "`include \"unused.vh\"", "`endif", "`undefineall", "`ifndef PICK",
    "`include \"external.vh\"", "module b; endmodule", "`endif"
  ].join("\n"));
  assert.deepEqual(modules.map(m => m.name), ["a", "b"]);
  assert.deepEqual(diagnostics.map(d => [d.code, d.line]), [["conditional-include-unsupported", 9]]);
});

test("malformed conditionals retain partial results and reach the bounded import log with source positions", () => {
  const text = ["`endif", "`ifdef", "`else", "module top; endmodule", "`else", "`elsif FLAG"].join("\n");
  const design = parseVerilog(text);
  assert.deepEqual(design.modules.map(m => m.name), ["top"]);
  assert.deepEqual(design.diagnostics.map(d => [d.code, d.line]), [
    ["conditional-unexpected-endif", 1], ["conditional-missing-name", 2],
    ["conditional-unexpected-else", 5], ["conditional-unexpected-elsif", 6], ["conditional-unterminated", 2]
  ]);
  const log = createProcessLog();
  logDesignDiagnostics((level, phase, message, details) => log.append({ level, phase, message, details }),
    design, "bad.v", 1, "left", false);
  const { details } = JSON.parse(log.toJsonLines());
  assert.equal(details.code, "netlist.parsed-with-warnings");
  assert.equal(details.operation, "import.netlist");
  assert.equal(details.compareSide, "left");
  assert.deepEqual(details.diagnosticExamples[0], { code: "conditional-unexpected-endif",
    line: 1, column: 1, fileName: "bad.v", severity: "warning" });
  assert.ok(parseVerilog("`endif\n".repeat(1200)).diagnostics.length <= 1000);
});
