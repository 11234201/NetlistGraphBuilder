import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import Elk from "../../vendor/elkjs-0.11.1/lib/elk.bundled.js";
import { inspectGraphNode } from "../../src/analysis/graphInspector.js";
import { buildCompareWorkspace } from "../../src/app/compareWorkspace.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { getExpressionSearchContribution } from "../../src/domains/netlist/expression_objects.js";
import { queryNetlistView } from "../../src/domains/netlist/netlist_view_query.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { MeasuredElkLayoutProvider } from "../../src/layout/measured_elk_layout.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const fixture = name => readFileSync(new URL(`../fixtures/rtl_always/${name}.v`, import.meta.url), "utf8");
const parse = source => parseVerilog(source).modules[0];
const operators = graph => graph.nodes.filter(node => node.operatorInfo?.origin === "expression");
const failures = graph => graph.diagnostics.filter(item => item.operation === "netlist.always.resolve");
const pinName = (node, edgePin) => node.portDescriptors.find(pin => pin.pin === edgePin)?.rawPin || edgePin;

function freeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const item of Object.values(value)) freeze(item);
  return Object.freeze(value);
}

test("the three complete combinational fixtures produce real MUX/operator graphs without latches or source mutation", () => {
  for (const [name, required] of [["06_comb_priority", ["MUX", "ADD"]], ["07_comb_case", ["MUX", "EQX"]], ["14_comb_defaults", ["MUX"]]]) {
    const module = freeze(parse(fixture(name))), before = JSON.stringify(module);
    const graph = buildSchematicGraph(module, { connectionMode: "bus" });
    const families = new Set(operators(graph).map(node => node.operatorInfo.family));
    for (const family of required) assert.ok(families.has(family), `${name}: missing ${family}`);
    assert.ok(!families.has("DFF") && !families.has("LATCH"));
    assert.deepEqual(failures(graph), [], name);
    assert.ok(operators(graph).every(node => node.operatorInfo.interfaceStatus === "verified" && node.operatorInfo.source.kind === "always"));
    assert.ok(graph.edges.some(edge => graph.nodes.find(node => node.id === edge.target)?.kind === "output"));
    assert.equal(JSON.stringify(module), before);
    assert.equal(module.cells.length, 0);
    assert.equal(module.assigns.length, 0);
  }
});

test("an incomplete combinational fixture reports the owning warning and contributes no fictitious combinational driver", () => {
  const module = freeze(parse(fixture("08_incomplete_comb"))), before = JSON.stringify(module);
  const graph = buildSchematicGraph(module), [warning] = failures(graph);
  assert.equal(warning.code, "always-inferred-latch");
  assert.equal(warning.moduleName, "incomplete_comb");
  assert.equal(warning.operation, "netlist.always.resolve");
  assert.equal(warning.severity, "warning");
  assert.equal(warning.partial, true);
  assert.equal(warning.span.line, 2);
  assert.equal(operators(graph).length, 0);
  assert.ok(!graph.nodes.some(node => node.kind === "cell" || node.kind === "assign"));
  const path = queryNetlistView(graph, { mode: "whole", showPath: { enabled: true, starts: ["input:a"], ends: ["output:y"] } },
    { useFanoutHubs: false });
  assert.notEqual(path.path.status, "complete");
  assert.equal(JSON.stringify(module), before);
});

test("a multibit if condition reaches the MUX through a full-vector boolean operation rather than an LSB resize", () => {
  const module = parse(`module vector_condition(input [1:0] condition,input [7:0] a,b,output logic [7:0] y);
    always_comb if (condition) y = a; else y = b;
  endmodule`);
  const graph = buildSchematicGraph(module, { connectionMode: "bus" }), cells = operators(graph);
  const mux = cells.find(node => node.operatorInfo.family === "MUX");
  assert.ok(mux);
  const selectEdges = graph.edges.filter(edge => edge.target === mux.id && pinName(mux, edge.targetPin) === "S");
  assert.equal(selectEdges.length, 1);
  const bool = graph.nodes.find(node => node.id === selectEdges[0].source);
  assert.ok(["REDUCE_OR", "LOGIC_NOT", "NE"].includes(bool?.operatorInfo?.family), "MUX select must retain a full-vector truth conversion");
  const frontier = [bool.id], visited = new Set(), conditionInputs = [];
  while (frontier.length) {
    const id = frontier.pop();
    if (visited.has(id)) continue;
    visited.add(id);
    for (const edge of graph.edges.filter(item => item.target === id)) {
      const source = graph.nodes.find(node => node.id === edge.source);
      if (source?.kind === "input" && source.ref?.name === "condition") conditionInputs.push(source);
      else if (source?.operatorInfo) frontier.push(source.id);
    }
  }
  assert.ok(conditionInputs.some(node => node.busWidth === 2 || node.ref?.range?.width === 2), "truth conversion must consume both condition bits");
  assert.ok(!cells.some(node => node.operatorInfo.conversions?.some(conversion => conversion.kind === "truncate" && conversion.fromWidth === 2 && conversion.toWidth === 1)));
  assert.deepEqual(failures(graph), []);
});

test("Single and Compare use the same combinational query, path and Inspector source while keeping side identity", async () => {
  const source = name => `module ${name}(input s,a,b,output reg y);
    always_comb if (s) y = a; else y = b;
  endmodule`;
  const [leftModule, rightModule] = freeze(parseVerilog(source("comb_left") + "\n" + source("comb_right"))).modules;
  assert.deepEqual([leftModule.name, rightModule.name], ["comb_left", "comb_right"]);
  const before = JSON.stringify([leftModule, rightModule]);
  const layoutProvider = getLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID), showPath = { enabled: true, starts: ["input:a"], ends: ["output:y"] };
  const single = await buildModuleWorkspace({ module: leftModule, moduleLibrary: [leftModule, rightModule], layoutProvider,
    useFanoutHubs: false, showPath });
  const compare = await buildCompareWorkspace({ leftModule, rightModule, moduleLibrary: [leftModule, rightModule], layoutProvider,
    useFanoutHubs: false, forceWhole: true, showPath: { left: showPath, right: { ...showPath, starts: ["input:b"] } } });
  assert.equal(single.graph.path.status, "complete");
  for (const side of ["left", "right"]) {
    const full = compare.fullGraphs[side], graph = compare.graphs[side], mux = operators(full).find(node => node.operatorInfo.family === "MUX");
    assert.ok(mux && graph.nodes.some(node => node.id === mux.id));
    const inspection = inspectGraphNode(full, mux), details = new Map(inspection.definitionRows);
    assert.equal(new Map(inspection.definitionPresentation.overview).get("Origin"), "RTL always_comb");
    assert.match(details.get("Process source"), side === "left" ? /Line 2, column/ : /Line 5, column/);
    const contribution = getExpressionSearchContribution(full, { documentId: "comb-document", unitId: full.moduleName, side });
    assert.equal(contribution.partial, false);
    assert.ok(contribution.entries.some(entry => entry.objectRef.localId === mux.ref.instance && entry.side === side));
    const queried = queryNetlistView(full, { mode: "whole", showPath: side === "left" ? showPath : { ...showPath, starts: ["input:b"] } },
      { useFanoutHubs: false });
    assert.equal(queried.path.status, "complete");
    assert.ok(queried.path.nodeIds.has(mux.id));
    assert.deepEqual(new Set(graph.nodes.map(node => node.id)), new Set(queried.visibleGraph.nodes.map(node => node.id)));
  }
  assert.deepEqual(new Set(single.fullGraph.nodes.map(node => node.id)), new Set(compare.fullGraphs.left.nodes.map(node => node.id)));
  assert.equal(JSON.stringify([leftModule, rightModule]), before);
});

function layoutSnapshot(graph) {
  const sort = list => list.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return { width: graph.width, height: graph.height,
    nodes: sort(graph.nodes.map(({ id, x, y, width, height, ports }) => ({ id, x, y, width, height, ports }))),
    edges: sort(graph.edges.map(({ id, source, target, sourcePin, targetPin, points }) => ({ id, source, target, sourcePin, targetPin, points }))) };
}

test("combinational source and graph permutations preserve AnchorLayered/ELK geometry and hard routing rules", async t => {
  const blocks = ["always_comb if (s) y = a + b; else y = c;", "always @* z = a ^ b;"];
  const source = statements => `module stable_comb(input s,input [3:0] a,b,c,output logic [3:0] y,z); ${statements.join("\n")} endmodule`;
  const firstModule = freeze(parse(source(blocks))), secondModule = freeze(parse("\n\n" + source([...blocks].reverse())));
  const before = JSON.stringify([firstModule, secondModule]);
  const providers = [getLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID), new MeasuredElkLayoutProvider({ elkFactory: () => new Elk() })];
  for (const layoutProvider of providers) {
    await t.test(`selected provider: ${layoutProvider.id}`, async () => {
      const options = { layoutProvider, useFanoutHubs: false, presentationPolicy: { connectionMode: "bus", gateSymbolMode: "rectangle" } };
      const first = await buildModuleWorkspace({ ...options, module: firstModule });
      const reordered = await buildModuleWorkspace({ ...options, module: secondModule });
      assert.ok(operators(first.fullGraph).some(node => node.operatorInfo.family === "MUX"));
      assert.deepEqual(validateLayoutGraph(first.graph), []);
      assert.deepEqual(validateLayoutGraph(reordered.graph), []);
      assert.deepEqual(layoutSnapshot(reordered.graph), layoutSnapshot(first.graph));
      const permuted = { ...first.fullGraph, nodes: [...first.fullGraph.nodes].reverse(), edges: [...first.fullGraph.edges].reverse() };
      const third = await buildModuleWorkspace({ ...options, module: firstModule, preparedFullGraph: permuted });
      assert.deepEqual(validateLayoutGraph(third.graph), []);
      assert.deepEqual(layoutSnapshot(third.graph), layoutSnapshot(first.graph));
      assert.equal(JSON.stringify([firstModule, secondModule]), before);
    });
  }
});
