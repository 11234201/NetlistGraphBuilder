import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { resolveOperatorProfile } from "../../src/infer/operator_profiles.js";
import { resolveCellSemantics } from "../../src/infer/cell_semantics.js";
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
function graph(source, connectionMode) {
  const design = parseVerilog(source), before = JSON.stringify(design);
  const result = buildWorkspaceGraph(design.modules[0], { moduleLibrary: design.modules, connectionMode });
  assert.equal(JSON.stringify(design), before);
  return result;
}
const parameters = "#(.A_WIDTH(8),.B_WIDTH(8),.Y_WIDTH(8),.A_SIGNED(0),.B_SIGNED(0))";

function splitCircuit(type, bit, mode, reverse = true) {
  const binary = "#(.A_WIDTH(2),.B_WIDTH(2),.Y_WIDTH(2),.A_SIGNED(0),.B_SIGNED(0))";
  const cell = type === "$mux" ? "\\$mux #(.WIDTH(2))" : "\\" + type + " " + binary;
  const select = type === "$mux" ? ".S(s)," : "";
  return graph(`module top(input a,b,c,d,s, output y); wire [1:0] p,q;
    ${cell} left(.A({a,b}),.B({c,d}),${select}.Y(p));
    ${cell} right(.A(${reverse ? "{b,a}" : "{a,b}"}),.B(${reverse ? "{d,c}" : "{c,d}"}),${select}.Y(q));
    \\$or #(.A_WIDTH(1),.B_WIDTH(1),.Y_WIDTH(1),.A_SIGNED(0),.B_SIGNED(0)) merge(.A(p[${bit}]),.B(q[${bit}]),.Y(y));
    endmodule`, mode);
}

function mergeStems(full) {
  const scope = createNetlistReconvergenceScope(full, full);
  const result = analyzeNetlistReconvergence(createNetlistStructureIndex(scope.model));
  assert.equal(result.status, "complete");
  return result.reconvergence.results.filter(item => item.mergeId === "cell:merge").map(item => item.stemId).sort();
}

test("RTLIL bitwise and mux paths use their actual data lanes, with shared select in both views", () => {
  for (const mode of ["buses", "bits"]) {
    for (const type of ["$xor", "$and", "$or", "$mux"]) {
      const select = type === "$mux" ? ["input:s"] : [];
      assert.deepEqual(mergeStems(splitCircuit(type, 0, mode)), select);
      const full = splitCircuit(type, 1, mode, false);
      const expected = ["input:a", "input:c", ...select];
      assert.deepEqual(mergeStems(full), expected);
      assert.deepEqual(mergeStems({ ...full, nodes: [...full.nodes].reverse(), edges: [...full.edges].reverse() }), expected);
    }
  }
});

test("RTLIL addition carries lower bits into higher outputs only", () => {
  for (const mode of ["buses", "bits"]) {
    assert.deepEqual(mergeStems(splitCircuit("$add", 0, mode)), []);
    assert.deepEqual(mergeStems(splitCircuit("$add", 1, mode)), ["input:a", "input:b", "input:c", "input:d"]);
  }
});

test("split RTLIL sign extension and reduction distinguish upper output bits", () => {
  const design = (operator, bit, inputs = ".A(a),.B(b)") => graph(`module top(input a,b, output y); wire [1:0] p,q;
    ${operator} left(${inputs},.Y(p));
    ${operator} right(${inputs},.Y(q));
    \\$or #(.A_WIDTH(1),.B_WIDTH(1),.Y_WIDTH(1),.A_SIGNED(0),.B_SIGNED(0)) merge(.A(p[${bit}]),.B(q[${bit}]),.Y(y));
    endmodule`, "bits");
  const extend = "\\$xor #(.A_WIDTH(1),.B_WIDTH(1),.Y_WIDTH(2),.A_SIGNED(1),.B_SIGNED(1))";
  assert.deepEqual(mergeStems(design(extend, 1)), ["input:a", "input:b"]);
  assert.deepEqual(mergeStems(design(extend.replace("B_SIGNED(1)", "B_SIGNED(0)"), 1)), []);
  const reduce = "\\$reduce_xor #(.A_WIDTH(1),.Y_WIDTH(2),.A_SIGNED(0))";
  assert.deepEqual(mergeStems(design(reduce, 0, ".A(a)")), ["input:a"]);
  assert.deepEqual(mergeStems(design(reduce, 1, ".A(a)")), []);
});

test("split operator structure is bounded by slots and uncertain repeated slots stop with a partial result", () => {
  const full = splitCircuit("$add", 1, "bits");
  const scope = createNetlistReconvergenceScope(full, full);
  const projected = scope.model.nodes.filter(node => node.id.startsWith("operator:"));
  assert.equal(projected.length, 6, "two 2-bit adders use two intervals and one shared carry apiece");
  for (const { id } of projected) assert.ok(["cell:left", "cell:right"].includes(scope.displayNodes.get(id).id));
  const incomplete = { ...full, nodes: full.nodes.map(node => node.id !== "cell:left" ? node : {
    ...node, pinEndpoints: node.pinEndpoints.map((pin, index) => index ? pin : {
      ...pin, connectionRepetitions: [{ count: 1000000, width: 1 }] })
  }) };
  const partial = createNetlistReconvergenceScope(incomplete, incomplete);
  const result = analyzeNetlistReconvergence(createNetlistStructureIndex(partial.model));
  assert.equal(result.status, "partial");
  assert.deepEqual(result.reconvergence.reasons, ["compact-display-boundary"]);
  assert.deepEqual(result.reconvergence.results, []);
});

test("zero-extended RTLIL operands cannot create paths through constant result bits", () => {
  const stems = (type, bit, mode) => {
    const op = "\\" + type + " #(.A_WIDTH(1),.B_WIDTH(2),.Y_WIDTH(4),.A_SIGNED(0),.B_SIGNED(0))";
    return mergeStems(graph(`module top(input a,b,c, output y); wire [3:0] p,q;
      ${op} left(.A(a),.B({b,c}),.Y(p));
      ${op} right(.A(a),.B({b,c}),.Y(q));
      \\$or #(.A_WIDTH(1),.B_WIDTH(1),.Y_WIDTH(1),.A_SIGNED(0),.B_SIGNED(0)) merge(.A(p[${bit}]),.B(q[${bit}]),.Y(y));
      endmodule`, mode));
  };
  for (const mode of ["buses", "bits"]) {
    assert.deepEqual(stems("$and", 1, mode), []);
    assert.deepEqual(stems("$or", 1, mode), ["input:b"]);
    assert.deepEqual(stems("$add", 2, mode), ["input:a", "input:b", "input:c"]);
    assert.deepEqual(stems("$add", 3, mode), []);
  }
});

test("an explicit alias cannot revive a constant high output as a reconvergence stem", () => {
  for (const connectionMode of ["buses", "bits"]) {
    for (const type of ["$reduce_xor", "$or", "$xor", "$add"]) {
      const binary = type !== "$reduce_xor";
      const circuit = bit => {
        const { modules } = parseVerilog(`module top(input a,b,c,d, output y);
          wire [2:0] p; wire aliasp,x,z;
          \\${type} #(.A_WIDTH(1),.Y_WIDTH(3),.A_SIGNED(0)${binary ? ",.B_WIDTH(1),.B_SIGNED(0)" : ""})
            op(.A(a),${binary ? ".B(b)," : ""}.Y(p));
          assign aliasp=p[${bit}];
          OR2 u(.A(aliasp),.B(c),.Y(x)); AND2 v(.A(aliasp),.B(d),.Y(z));
          XOR2 merge(.A(x),.B(z),.Y(y)); endmodule`);
        return buildWorkspaceGraph(modules[0], { moduleLibrary: modules, connectionMode, showAliases: true });
      };
      assert.deepEqual(mergeStems(circuit(2)), []);
      assert.equal(mergeStems(circuit(0)).length, 1);
    }
  }
});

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
  for (const type of ["$pmux_extra", "$xor_extra", "$custom", "$XOR"]) assert.equal(resolve(type, binaryParameters).applicable, false);
});

test("exact simlib profiles use the parameter layout of their own arity and reject lookalikes", () => {
  const groups = [
    [["sub", "mul", "div", "mod", "xnor", "logic_and", "logic_or", "lt", "le", "eq", "ne", "eqx", "nex", "ge", "gt"],
      binaryParameters, { A: 8, B: 4, Y: 8 }],
    [["not", "logic_not", "neg", "pos", "reduce_and", "reduce_or", "reduce_xor", "reduce_xnor", "reduce_bool"],
      { A_WIDTH: 8, Y_WIDTH: 1, A_SIGNED: 0 }, { A: 8, Y: 1 }],
    [["buf"], { WIDTH: 8 }, { A: 8, Y: 8 }]
  ];
  for (const [names, params, widths] of groups) {
    for (const name of names) {
      const type = "$" + name;
      const info = resolve(type, params, widths);
      assert.equal(info.family, name.toUpperCase(), type);
      assert.equal(info.interfaceStatus, "verified", type);
      assert.equal(resolve(type, params, { ...widths, A: 7 }).interfaceStatus, "mismatch", type);
      assert.equal(resolve(type, {}, widths).interfaceStatus, "unknown", type);
      assert.equal(resolve(type + "_extra", params, widths).applicable, false, type);
    }
  }
});

test("RTLIL mux and packed pmux agree with their gate classification and keep distinct select widths", () => {
  for (const mode of ["buses", "bits"]) {
    const full = graph(`module top(input [3:0] a,b, input [11:0] data, input [2:0] s, output [3:0] y,z);
      \\$mux #(.WIDTH(4)) m(.A(a),.B(b),.S(s[0]),.Y(y));
      \\$pmux #(.WIDTH(4),.S_WIDTH(3)) p(.A(a),.B(data),.S(s),.Y(z)); endmodule`, mode);
    const [mux, pmux] = ["m", "p"].map(name => full.nodes.find(node => node.ref?.instance === name));
    assert.deepEqual([mux.gateKind, pmux.gateKind], ["mux", "pmux"]);
    for (const node of [mux, pmux]) {
      assert.equal(node.operatorInfo.provenance, "premapped");
      assert.equal(node.operatorInfo.interfaceStatus, "verified");
      assert.equal(node.pinDirections.Y.direction, "output");
      assert.ok(node.portDescriptors.some(port => port.rawPin === "S" && port.direction === "input" && port.role === "select"));
    }
    assert.deepEqual(pmux.operatorInfo.ports.map(port => [port.role, port.actualWidth]),
      [["default-data", 4], ["packed-data", 12], ["select", 3], ["result", 4]]);
    assert.equal(pmux.operatorInfo.properties.selectEncoding.value, "one-hot");
    assert.equal(pmux.operatorInfo.properties.branchOrder.value, "lsb-first");
    assert.equal(cellRole(mux), "gate");
    assert.equal(cellRole(pmux), "boundary");
    assert.equal(pmux.operatorInfo.analysisSemantics, undefined);
  }
  const widths = { A: 4, B: 12, S: 3, Y: 4 };
  const missing = resolve("$pmux", { WIDTH: 4 }, widths);
  assert.equal(missing.interfaceStatus, "unknown");
  assert.ok(missing.diagnostics.some(item => item.reason === "yosys-parameter-unresolved:S_WIDTH"));
  for (const S_WIDTH of [0, 2]) {
    assert.equal(resolve("$pmux", { WIDTH: 4, S_WIDTH }, widths).interfaceStatus, "mismatch");
  }
  const invalid = resolve("$pmux", { WIDTH: 4, S_WIDTH: 3 }, { ...widths, B: 11 });
  assert.equal(invalid.interfaceStatus, "mismatch");
  assert.ok(invalid.diagnostics.some(item => item.code === "vector-interface-mismatch" && item.pin === "B" && item.expected === 12));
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

test("Yosys scalar mapped gates keep exact dependencies and mux select with provider directions", () => {
  const overrides = { A: "input", B: "input", S: "input", Y: "output" };
  for (const type of ["$_ANDNOT_", "$_ORNOT_", "$_MUX_"]) {
    const mux = type === "$_MUX_", inputs = mux ? ["A", "B", "S"] : ["A", "B"];
    const pins = [...inputs, "Y"].map(pin => ({ pin, net: pin.toLowerCase() }));
    const infer = (pins, width) => resolveCellSemantics({ type, instance: "u", pins },
      { overrides, getPinWidth: pin => pin.pin === "A" ? width : 1 });
    const matched = infer(pins, 1);
    assert.deepEqual(matched.diagnostics, []);
    assert.deepEqual(matched.kind, { kind: mux ? "mux" : "complex", source: "builtin" });
    assert.deepEqual(matched.builtinCell.outputs.Y, inputs);
    if (mux) assert.deepEqual(matched.pinDirections.S, { direction: "input", source: "override", role: "select" });
    for (const invalid of [infer(pins, 2), infer(pins.slice(1), 1)]) {
      assert.equal(invalid.kind.kind, "blackbox");
      assert.equal(invalid.diagnostics.length, 1);
      assert.equal(invalid.diagnostics[0].code, "builtin-interface-mismatch");
      assert.equal(invalid.diagnostics[0].instance, "u");
      assert.equal(invalid.diagnostics[0].severity, "warning");
    }
    assert.equal(resolveCellSemantics({ type: type + "other", pins }).builtinCell, null);
  }
});

test("Yosys DFF validates clock polarity and actual bus widths without assuming reset semantics", () => {
  const widths = { CLK: 1, D: 4, Q: 4 }, params = { WIDTH: 4, CLK_POLARITY: 1 };
  const result = resolve("$dff", params, widths);
  assert.equal(result.interfaceStatus, "verified");
  assert.equal(result.analysisSemantics, "sequential");
  assert.equal(result.properties.clockEdge.value, "rising");
  assert.equal(result.properties.resetKind, undefined);
  assert.equal(resolve("$dff", params, { ...widths, D: 2 }).interfaceStatus, "mismatch");
  assert.equal(resolve("$dff", params, { ...widths, CLK: 2 }).interfaceStatus, "mismatch");
  const absent = resolve("$dff", { WIDTH: 4 }, widths);
  assert.equal(absent.interfaceStatus, "unknown");
  assert.ok(absent.diagnostics.some(item => item.reason === "yosys-parameter-unresolved:CLK_POLARITY"));
});

test("Yosys optimized ADFFE keeps async reset and requires a scalar enable with explicit polarity", () => {
  const params = { WIDTH: 8, CLK_POLARITY: 1, ARST_POLARITY: 1, ARST_VALUE: 0 };
  const widths = { CLK: 1, ARST: 1, EN: 1, D: 8, Q: 8 };
  const enabled = { ...params, EN_POLARITY: 0 };
  const result = resolve("$adffe", enabled, widths);
  assert.equal(result.interfaceStatus, "verified");
  assert.equal(result.analysisSemantics, "sequential");
  assert.equal(result.properties.enablePolarity.value, "active-low");
  assert.equal(result.properties.resetKind.value, "async");
  assert.equal(result.ports.find(pin => pin.name === "EN").role, "enable");
  assert.equal(resolve("$adffe", enabled, { ...widths, EN: 2 }).interfaceStatus, "mismatch");
  assert.equal(resolve("$adffe", { ...params, EN_POLARITY: 2 }, widths).interfaceStatus, "mismatch");
  assert.ok(resolve("$adffe", params, widths).diagnostics.some(item => item.reason === "yosys-parameter-unresolved:EN_POLARITY"));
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
