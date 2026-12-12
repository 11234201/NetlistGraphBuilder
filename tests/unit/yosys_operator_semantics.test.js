import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { resolveOperatorProfile } from "../../src/infer/operator_profiles.js";
import { cellRole, createNetlistReconvergenceScope } from "../../src/domains/netlist/reconvergence_scope.js";
import { createNetlistStructureIndex, analyzeNetlistReconvergence } from "../../src/domains/netlist/reconvergence_analysis.js";
import { createCellRecognitionReporter } from "../../src/app/cell_recognition_log.js";
import { createProcessLog } from "../../src/app/processLog.js";

const binaryParameters = { A_WIDTH: 8, B_WIDTH: 4, Y_WIDTH: 8, A_SIGNED: 1, B_SIGNED: 0 };
function resolve(type, parameters, widths = { A: 8, B: 4, Y: 8 }) {
  return resolveOperatorProfile({ cellType: type, instance: "u", parameters,
    pins: Object.entries(widths).map(([name, actualWidth]) => ({ name, actualWidth,
      direction: ["Y", "Q"].includes(name) ? "output" : "input", directionSource: "upstream-interface" })) });
}
function graph(source) {
  const design = parseVerilog(source), before = JSON.stringify(design);
  const result = buildWorkspaceGraph(design.modules[0], { moduleLibrary: design.modules });
  assert.equal(JSON.stringify(design), before);
  return result;
}
const parameters = "#(.A_WIDTH(8),.B_WIDTH(8),.Y_WIDTH(8),.A_SIGNED(0),.B_SIGNED(0))";

test("exact RTLIL profiles validate parameters, actual widths and signedness independently", () => {
  for (const type of ["$add", "$and", "$or", "$xor"]) {
    const result = resolve(type, binaryParameters);
    assert.equal(result.interfaceStatus, "verified", type);
    assert.equal(result.signed, false);
    assert.equal(result.analysisSemantics, "combinational");
    assert.equal(result.profileSource, "yosys-rtlil-simlib");
    assert.equal(resolve(type, { ...binaryParameters, A_SIGNED: 1, B_SIGNED: 1 }).signed, true);
    const wrong = resolve(type, { ...binaryParameters, A_WIDTH: 7 });
    assert.equal(wrong.interfaceStatus, "mismatch");
    assert.equal(wrong.analysisSemantics, undefined);
    assert.ok(wrong.diagnostics.some(item => item.code === "vector-interface-mismatch"));
    const absent = resolve(type, {});
    assert.equal(absent.interfaceStatus, "unknown");
    assert.ok(absent.diagnostics.some(item => item.reason === "yosys-parameter-unresolved:A_WIDTH"));
    assert.equal(resolve(type, { ...binaryParameters, B_SIGNED: 2 }).interfaceStatus, "mismatch");
  }
  assert.equal(resolve("$mux", { WIDTH: 8 }, { A: 8, B: 8, S: 1, Y: 8 }).interfaceStatus, "verified");
  assert.equal(resolve("$mux", { WIDTH: 8 }, { A: 8, B: 8, S: 2, Y: 8 }).interfaceStatus, "mismatch");
  assert.equal(resolve("$reduce_xor", { A_WIDTH: 8, Y_WIDTH: 1, A_SIGNED: 0 }, { A: 8, Y: 1 }).interfaceStatus, "verified");
  for (const type of ["$pmux", "$xor_extra", "$custom", "$XOR"]) assert.equal(resolve(type, binaryParameters).applicable, false);
});

test("verified vector operators expose two reconvergent branches without bit blasting or IR mutation", () => {
  const full = graph(`module top(input [7:0] s,a,b, output [7:0] y); wire [7:0] p,q;
    \\$xor ${parameters} left(.A(s),.B(a),.Y(p));
    \\$and ${parameters} right(.A(s),.B(b),.Y(q));
    \\$add ${parameters} merge(.A(p),.B(q),.Y(y)); endmodule`);
  for (const node of full.nodes.filter(node => node.kind === "cell")) {
    assert.equal(node.operatorInfo.interfaceStatus, "verified");
    assert.equal(cellRole(node), "gate");
  }
  const analyze = graph => analyzeNetlistReconvergence(createNetlistStructureIndex(createNetlistReconvergenceScope(graph, graph).model)).reconvergence;
  const result = analyze(full);
  assert.equal(result.status, "complete");
  assert.ok(result.results.some(item => item.mergeId === "cell:merge" && item.paths.length === 2));
  assert.deepEqual(analyze({ ...full, nodes: [...full.nodes].reverse(), edges: [...full.edges].reverse() }), result);
  const invalid = graph(`module top(input [7:0] s,a, output [7:0] y);
    \\$xor #(.A_WIDTH(7),.B_WIDTH(8),.Y_WIDTH(8),.A_SIGNED(0),.B_SIGNED(0)) u(.A(s),.B(a),.Y(y)); endmodule`);
  const node = invalid.nodes.find(node => node.ref?.instance === "u");
  assert.equal(node.operatorInfo.interfaceStatus, "mismatch");
  assert.equal(cellRole(node), "boundary");
  const report = createCellRecognitionReporter(), log = createProcessLog();
  const logger = (level, phase, message, details) => log.append({ level, phase, message, details });
  const context = { document: { documentId: "rtlil", sourceRevision: 3 }, side: "left", requestId: "rtlil-1" };
  report(logger, invalid, context); report(logger, invalid, context);
  const entries = log.toJsonLines().trim().split("\n").map(JSON.parse);
  const owned = entries.filter(entry => entry.details.operation === "cell.recognize");
  assert.equal(owned.length, 1);
  assert.equal(owned[0].level, "warning");
  assert.deepEqual([owned[0].details.documentId, owned[0].details.documentRevision, owned[0].details.side], ["rtlil", 3, "left"]);
  assert.ok(owned[0].details.diagnostics.some(item => item.code === "vector-interface-mismatch" && item.instance === "u"));
  assert.doesNotThrow(() => createCellRecognitionReporter()(() => { throw Error("sink"); }, invalid, context));
});

test("ADFF control evidence stays a sequential boundary; declarations and explicit overrides take priority", () => {
  const source = `module top(input clk,r, input [7:0] d, output [7:0] q);
    \\$adff #(.WIDTH(8),.CLK_POLARITY(0),.ARST_POLARITY(1),.ARST_VALUE(0)) u(.CLK(clk),.ARST(r),.D(d),.Q(q)); endmodule`;
  const full = graph(source), node = full.nodes.find(node => node.ref?.instance === "u");
  assert.equal(node.operatorInfo.interfaceStatus, "verified");
  assert.equal(node.operatorInfo.properties.clockEdge.value, "falling");
  assert.equal(node.operatorInfo.properties.resetKind.value, "async");
  assert.equal(node.operatorInfo.analysisSemantics, "sequential");
  assert.equal(cellRole(node), "boundary");
  const hierarchical = graph(source + "\nmodule \\$adff (input CLK,ARST, input[7:0] D,output[7:0] Q); endmodule");
  assert.equal(hierarchical.nodes.find(node => node.ref?.instance === "u").operatorInfo, undefined);
  assert.equal(cellRole({ ...node, hasExplicitGateKind: true, gateKind: "blackbox" }), "boundary");
});
