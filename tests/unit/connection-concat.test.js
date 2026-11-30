// Historical source identifiers/input were redacted on 2026-12-01; this archival revision is not a validated release.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { getPinNetReferences } from "../../src/netlist/model.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { createModuleConnectivityTemplate } from "../../src/domains/netlist/hierarchy_connectivity.js";
import { inspectGraphNode } from "../../src/analysis/graphInspector.js";
import { inferCellKind, inferPinDirection } from "../../src/infer/defaultCellRules.js";
import { applyWorkspaceGraphTransforms } from "../../src/app/graphWorkspace.js";
import { layoutGraph } from "../../src/layout/simpleLayered.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { renderSchematicSvg } from "../../src/domains/netlist/netlist_scene.js";

test("pin concatenations preserve nested order, escaped names, constants and spaced selects", () => {
  const module = parseVerilog(String.raw`module m(a, y);
    input [3:0] a; output y; wire \q[0] ;
    MYSTERY u(.A({a [3], {\q[0] , 1'b0}, a[0]}), .Y(y));
    endmodule`).modules[0];
  const pin = module.cells[0].pins[0];
  assert.equal(pin.net, "");
  assert.equal(pin.connection.kind, "concat");
  assert.equal(pin.connection.items[1].kind, "concat");
  assert.deepEqual(getPinNetReferences(pin).map((ref) => [ref.name, ref.displayName]), [
    ["a[3]", "a[3]"], ["q[0]", "\\q[0]"], ["1'b0", "1'b0"], ["a[0]", "a[0]"]
  ]);
  assert.ok(!module.nets.some((net) => net.name === "{"));
});

test("unsupported pin expressions report a diagnostic instead of silently truncating", () => {
  const module = parseVerilog("module m; MYSTERY u(.A(a & b), .B(a&b), .Y(y)); endmodule").modules[0];
  assert.equal(module.cells[0].pins[0].net, "");
  assert.equal(module.cells[0].pins[0].connection.kind, "unsupported");
  assert.equal(module.cells[0].pins[1].connection.kind, "unsupported");
  assert.equal(module.diagnostics.length, 2);
  assert.deepEqual(getPinNetReferences(module.cells[0].pins[0]), []);
});

test("output concatenations drive each constituent net without mutating source IR", () => {
  const module = parseVerilog("module m(input a, output x, output y); MYSTERY u(.A(a), .Y({x,y})); endmodule").modules[0];
  const original = JSON.stringify(module);
  const graph = buildSchematicGraph(module);
  assert.deepEqual(graph.edges.filter((edge) => edge.source === "cell:u").map((edge) => edge.net).sort(), ["x", "y"]);
  assert.deepEqual(graph.nodes.find((node) => node.id === "cell:u").metadata.outputNets, ["x", "y"]);
  assert.equal(JSON.stringify(module), original);
});

// Historical test containing a retired design input removed during the 2026-12-01 source audit.


test("UNIT rules distinguish bitwise inversion from logical and comparison operators", () => {
  for (const [type, kind] of [["ARCHIVED_ADFFR_PN_GATE", "dff"], ["ARCHIVED_AND", "and"],
    ["ARCHIVED_OR", "or"], ["ARCHIVED_NOT", "inv"], ["ARCHIVED_LOGIC_NOT", "blackbox"], ["ARCHIVED_EQ", "blackbox"]]) {
    assert.deepEqual(inferCellKind(type), { kind, source: "rule" });
    assert.equal(inferPinDirection(type === "ARCHIVED_ADFFR_PN_GATE" ? "Q" : "Y", type).direction, "output");
  }
  for (const pin of ["clocked_on", "next_state", "clear"]) {
    assert.deepEqual(inferPinDirection(pin, "ARCHIVED_ADFFR_PN_GATE"), { direction: "input", source: "cell-rule" });
  }
  assert.equal(inferCellKind("ARCHIVED_UNDOCUMENTED").source, "unknown");
});

test("UNIT captions preserve the entire enclosed type and explicit title in exported scenes", () => {
  const module = parseVerilog("module m(input a, output q); ARCHIVED_ADFFR_PN_GATE u(.next_state(a), .Q(q)); endmodule").modules[0];
  const render = (overrides) => {
    const graph = buildSchematicGraph(module, { overrides, builtinCellRecognition: false });
    assert.equal(graph.nodes.find((node) => node.id === "cell:u").subtitle, "ARCHIVED_ADFFR_PN_GATE");
    return renderSchematicSvg(layoutGraph(graph));
  };
  assert.match(render({}), />ADFFR_PN<\/text>/);
  assert.match(render({ nodeProperties: { "cell:u": { title: "Custom caption" } } }), />Custom caption<\/text>/);
});

// Historical test containing a retired design input removed during the 2026-12-01 source audit.

