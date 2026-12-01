import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { getPinNetReferences } from "../../src/netlist/model.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { createModuleConnectivityTemplate } from "../../src/domains/netlist/hierarchy_connectivity.js";
import { inspectGraphNode } from "../../src/analysis/graphInspector.js";
import { applyWorkspaceGraphTransforms } from "../../src/app/graphWorkspace.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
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

test("synthetic concatenation terminals complete the full layout and SVG rendering pipeline", async () => {
  const source = await readFile(new URL("../fixtures/concatenated_registers.v", import.meta.url), "utf8");
  const graph = applyWorkspaceGraphTransforms(buildSchematicGraph(parseVerilog(source).modules[0]));
  const positioned = await getLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID).layout(graph);
  assert.equal(positioned.layoutStatus, "routed");
  assert.ok(positioned.edges.every((edge) => edge.points?.length >= 2));
  assert.deepEqual(validateLayoutGraph(positioned, { checkObstacles: true, checkBounds: true }), []);
  const svg = renderSchematicSvg(positioned);
  assert.ok(svg.includes("<svg"));
  assert.ok(svg.includes("ALPHA_EQ_CELL"));
  assert.ok(svg.includes("state[0]"));
});

test("ordered register concatenations agree in graphs, templates and inspection", async () => {
  const source = await readFile(new URL("../fixtures/concatenated_registers.v", import.meta.url), "utf8");
  const module = parseVerilog(source).modules[0];
  const original = JSON.stringify(module);
  const graph = buildSchematicGraph(module);
  assert.equal(module.cells.length, 6);
  assert.equal(graph.nodes.filter((node) => node.gateKind === "dff").length, 4);
  assert.equal(graph.nodes.filter((node) => node.kind === "implicit").length, 0);
  const compare = module.cells.find((cell) => cell.instance === "compare");
  assert.deepEqual(getPinNetReferences(compare.pins[1]).map((ref) => ref.name),
    [0, 3, 2, 1].map((index) => `state[${index}]`));
  for (const [instance, pin] of [["compare", "A"], ["compare", "B"], ["reduce", "A"]]) {
    const edges = graph.edges.filter((edge) => edge.target === `cell:${instance}` && edge.targetPin.startsWith(`${pin}{`));
    assert.equal(edges.length, 4);
    assert.equal(new Set(edges.map((edge) => edge.targetPin)).size, 4);
    assert.deepEqual(new Set(edges.map((edge) => edge.net)),
      new Set(Array.from({ length: 4 }, (_, index) => `state[${index}]`)));
    assert.ok(edges.every((edge) => graph.nodes.find((node) => node.id === edge.source)?.gateKind === "dff"));
  }
  const template = createModuleConnectivityTemplate(module);
  assert.ok(template.connections.get("state[0]").loads.some((load) => load.localId === "compare" && load.pin === "B"));
  const inspection = inspectGraphNode(graph, graph.nodes.find((node) => node.id === "cell:compare"));
  assert.equal(inspection.connections.filter((connection) => connection.pin.startsWith("A{")).length, 4);
  assert.equal(JSON.stringify(module), original);
});
