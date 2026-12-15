import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createCellRecognitionReporter } from "../../src/app/cell_recognition_log.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { netlistFeature } from "../../src/domains/netlist/netlist_feature.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { queryNetlistView } from "../../src/domains/netlist/netlist_view_query.js";
import { projectPartialOutputs } from "../../src/domains/netlist/partial_output_projection.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { getSignalConnectionQuery } from "../../src/netlist/signal_connection_query.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const low = [7, 6, 5, 4, 3, 2, 1, 0], high = low.map(bit => bit + 8);
const outputs = graph => graph.nodes.filter(node => node.kind === "output");
const implicit = graph => graph.nodes.filter(node => node.kind === "implicit").map(node => node.ref.name).sort();
const byBit = (graph, bit) => outputs(graph).find(node => node.ref.bitIndex === bit);
const fullGraph = (text, options) => {
  const { modules } = parseVerilog(text);
  return buildWorkspaceGraph(modules[0], { moduleLibrary: modules, ...options });
};
const wholeBus = (graph, transforms) =>
  projectNetlistBuses(queryNetlistView(graph, { mode: "whole" }, transforms).visibleGraph, graph);

for (const fixture of ["direct", "concat", "via_wire"]) {
  test(`partial_output_${fixture} shares Whole projection across workspaces while preserving every logical bit`, async () => {
    const text = await readFile(new URL(`../fixtures/multibit/partial_output_${fixture}.v`, import.meta.url), "utf8");
    const document = netlistFeature.importSource({ text });
    const moduleLibrary = document.model.modules;
    const before = structuredClone(document.model);
    for (const connectionMode of ["bus", "bits"]) {
      const presentationPolicy = { connectionMode };
      const { fullGraph: full, graph } = await buildModuleWorkspace({
        module: moduleLibrary[0], moduleLibrary, presentationPolicy, layoutProvider: getLayoutProvider()
      });
      const { visibleGraph } = netlistFeature.queryView(document, { unitId: "top", mode: "whole" }, { presentationPolicy });
      assert.deepEqual(outputs(graph).map(node => node.id), outputs(visibleGraph).map(node => node.id));
      assert.deepEqual(graph.hiddenOutputBits, { y: high });
      assert.deepEqual(visibleGraph.hiddenOutputBits, graph.hiddenOutputBits);
      assert.equal(outputs(full).length, 16);
      assert.deepEqual(implicit(full), high.map(bit => `y[${bit}]`).sort());
      assert.equal(full.diagnostics.filter(d => d.code === "net-unresolved-driver").length, 8);
      assert.deepEqual(graph.diagnostics, full.diagnostics);
      assert.deepEqual(implicit(graph), []);
      assert.ok(!graph.nodes.some(node => node.gateKind === "join"));
      const port = outputs(graph)[0];
      assert.deepEqual(port.outputCoverage, { declaredWidth: 16, visible: low, driven: low, undriven: high });
      assert.deepEqual(port.outputCoverage, outputs(visibleGraph)[0].outputCoverage);
      if (connectionMode === "bits") {
        assert.deepEqual(outputs(graph).map(node => node.ref.bitIndex), low);
        assert.ok(outputs(graph).every(node => node.outputCoverage === port.outputCoverage));
        continue;
      }

      assert.deepEqual([port.label, port.busWidth, port.ref.range.width], ["y [7:0]", 8, 16]);
      assert.deepEqual(port.logicalNodeIds.toSorted(), low.map(bit => byBit(full, bit).id).sort());
      assert.deepEqual(port.logicalPorts.map(item => item.name).sort(), low.map(bit => `y[${bit}]`).sort());
      const { displayNodeIds, displayEdgeIds } = graph.busProjection;
      for (const node of outputs(full)) {
        const edge = full.edges.find(edge => edge.target === node.id);
        const shown = low.includes(node.ref.bitIndex);
        assert.equal(displayNodeIds[node.id], shown ? port.id : undefined);
        assert.equal(Object.hasOwn(displayEdgeIds, edge.id), shown);
      }
      const child = graph.nodes.find(node => node.id === "cell:a");
      const pin = child.portDescriptors.find(pin => pin.pin === "y");
      const width = fixture === "direct" ? 8 : 16;
      assert.deepEqual([pin.direction, pin.formalWidth, pin.actualWidth, pin.busWidth], ["output", 16, width, width]);
      const split = graph.nodes.find(node => node.gateKind === "split");
      const branch = graph.edges.find(edge => edge.target === port.id);
      assert.equal(branch.busWidth, 8);
      if (fixture === "direct") {
        assert.equal(branch.source, child.id);
        assert.equal(split, undefined);
        assert.deepEqual(pin.connectionConversion, { direction: "output", kind: "truncate", fromWidth: 16, toWidth: 8 });
      } else {
        assert.equal(branch.source, split.id);
        assert.deepEqual(split.busAdapter.taps.map(tap => [tap.rangeLabel, tap.status]),
          [["[15:8]", "unused"], ["[7:0]", undefined]]);
      }
    }
    assert.deepEqual(document.model, before);
  });
}

test("actual destination indices, source ordinal and declaration order stay independent", () => {
  const swapped = wholeBus(fullGraph(`module top(output [15:0] y); wire [7:0] spare;
    child a(.y({y[7:0], spare})); endmodule module child(output [15:0] y); endmodule`));
  assert.deepEqual(swapped.nodes.find(node => node.gateKind === "split").busAdapter.taps.map(tap =>
    [tap.rangeLabel, tap.status]), [["[15:8]", undefined], ["[7:0]", "unused"]]);
  assert.equal(outputs(swapped)[0].label, "y [7:0]");

  for (const [declaration, slice, visible] of [
    ["15:0", "15:8", high], ["0:15", "4:7", [4, 5, 6, 7]], ["12:5", "10:8", [10, 9, 8]],
    ["-2:-9", "-4", [-4]], ["N:0", "1", [1]]
  ]) {
    const source = `module top #(parameter N=7)(output [${declaration}] y);
      child a(.y(y[${slice}])); endmodule module child(output [7:0] y); endmodule`;
    const bus = wholeBus(fullGraph(source, { occurrencePath: ["u0"] }));
    const [port] = outputs(bus);
    assert.deepEqual([port.ref.name, port.label, port.busWidth], ["y", `y [${slice}]`, visible.length]);
    assert.deepEqual(port.outputCoverage.visible, visible);
    assert.ok(port.logicalPorts.every(item => item.occurrencePath[0] === "u0"));
  }
});

test("nonadjacent bits still join and escaped scalar lookalikes keep their distinct identities", () => {
  const full = fullGraph(String.raw`module top(input [2:0] x, output [7:0] \port/y , output \port/y[5] );
    assign \port/y [7:6] = x[2:1]; assign \port/y [0] = x[0]; endmodule`);
  const bus = wholeBus(full), [port, scalar] = outputs(bus);
  assert.equal(port.label, "\\port/y [7:6],[0]");
  assert.deepEqual(bus.hiddenOutputBits, { "port/y": [5, 4, 3, 2, 1] });
  assert.equal(scalar.ref.displayName, "\\port/y[5]");
  assert.equal(bus.edges.find(edge => edge.target === scalar.id).net, scalar.ref.name);
  assert.deepEqual(implicit(bus), [scalar.ref.name]);
  const join = bus.nodes.find(node => node.gateKind === "join");
  assert.deepEqual(join.busAdapter.taps.map(tap => tap.rangeLabel), ["[7:6]", "[0]"]);
  assert.equal(bus.edges.find(edge => edge.source === join.id).logicalSignalRange, undefined);
});

test("raw child loads, expressions and even folded dead aliases protect their undriven lanes", () => {
  const body = ["assign y[7:0] = x;", "reader a(.I(y[10]));", "assign p=y[12];", "assign q=~y[14];"];
  for (const statements of [body, body.toReversed()]) for (const showAliases of [false, true]) {
    const full = fullGraph(`module top(input [7:0] x, output [15:0] y); wire p,q;
      ${statements.join(" ")} endmodule module reader(input I); endmodule`, { showAliases });
    const before = structuredClone(full);
    const query = getSignalConnectionQuery(full), range = query.resolveRange("y");
    const evidence = query.query(range);
    for (const graph of [full, { ...full, nodes: full.nodes.toReversed(), edges: full.edges.toReversed() }]) {
      const bus = wholeBus(graph);
      assert.deepEqual(bus.hiddenOutputBits, { y: [15, 13, 11, 9, 8] });
      assert.deepEqual(implicit(bus), ["y[10]", "y[12]", "y[14]"]);
      assert.deepEqual(outputs(bus)[0].outputCoverage, {
        declaredWidth: 16, visible: [14, 12, 10, ...low], driven: low, undriven: high
      });
      assert.equal(bus.diagnostics.find(d => d.net === "y[10]").moduleInput.instance, "a");
      assert.deepEqual(getSignalConnectionQuery(graph).query(range), evidence);
    }
    assert.deepEqual(full, before);
  }
});

test("explicit X/Z, repeated sources and a floating alias are preserved as authored", () => {
  const source = `module top(input x, output [7:0] y); wire missing;
    assign y[1:0]={x,x}; assign y[3:2]=2'bzx; assign y[5]=missing; endmodule`;
  for (const showAliases of [false, true]) {
    const bus = wholeBus(fullGraph(source, { showAliases }));
    assert.deepEqual(implicit(bus), ["missing"]);
    assert.deepEqual(outputs(bus)[0].outputCoverage,
      { declaredWidth: 8, driven: [3, 2, 1, 0], undriven: [7, 6, 5, 4], visible: [5, 3, 2, 1, 0] });
    assert.ok(bus.nodes.some(node => node.gateKind === "join"));
    assert.deepEqual(bus.nodes.filter(n => n.kind === "constant").map(n => n.label).sort(), ["1'bx", "1'bz"]);
    assert.equal(bus.nodes.filter(n => n.kind === "assign").length, showAliases ? 5 : 0);
  }
});

test("missing output evidence, ambiguous drivers and partial views retain the input by identity", () => {
  const cases = [
    "module top(); endmodule",
    "module top(output y); endmodule",
    "module top(input x, inout [7:0] y); assign y[1]=x; endmodule",
    "module top(input x, output [7:0] y); assign y={8{x}}; endmodule",
    "module top(output [7:0] y); endmodule",
    "module top(input x, output [7:0] y); assign y[1]=x; assign y[1]=x; endmodule",
    "module top(input x, output [7:0] y); assign y[1]=x; FOO f(.I(x),.J(y[2])); endmodule",
    "module top(input x, output [7:0] y); assign y[1]=x; wire w,t; assign y[2]=t; assign t=w; FOO f(.I(x),.J(w)); endmodule",
    "module top(input x, output [7:0] y); assign y[1]=x; assign y[2]=y[3]; assign y[3]=y[2]; endmodule",
    "module top(input x, output [7:0] y); assign y[1]=x; wire w; assign w=y; endmodule",
    "module top(input x, output [7:0] y); assign y[1]=x; assign y[4]=unknown_function(y[6]); endmodule",
    "module top(input x, output [7:0] y); assign y[1]=x; assign y[4]=y[UNKNOWN]; endmodule",
    "module top(input x, output [7:0] y); assign y[1]=x; assign y[4]=y[8]; endmodule",
    "module top(input x, output [W:0] y); assign y[1]=x; endmodule",
    "module top(input x, output [1000000000:0] y); assign y[1]=x; endmodule"
  ];
  for (const text of cases) {
    const graph = fullGraph(text);
    assert.equal(projectPartialOutputs(graph), graph, text);
    if (text.includes("1000000000")) assert.ok(graph.nodes.length < 10);
  }
  const text = "module top(input x, output [7:0] y); assign y[1]=x; endmodule";
  const limited = fullGraph(text, { maximumMaterializedBits: 0 });
  assert.equal(projectPartialOutputs(limited), limited);
  assert.ok(limited.diagnostics.some(item => item.code === "vector-width-limit"));
  const module = parseVerilog(text).modules[0];
  const provider = buildWorkspaceGraph({ ...module, providerBinding: { sourceRevision: "r1" } });
  assert.equal(projectPartialOutputs(provider), provider);
});

test("timing, user overrides and excluded nets keep their own endpoints without changing the coverage", () => {
  const source = "module top(input x, output [7:0] y); assign y[1]=x; endmodule";
  const explicit = byBit(fullGraph(source), 7).id;
  const full = fullGraph(source, { graphOverrides: { nodeProperties: { [explicit]: { title: "Keep" } } } });
  const marked = { ...full, nodes: full.nodes.map(node => node === byBit(full, 6) ? { ...node, timing: { slack: 1 } } : node) };
  const bus = wholeBus(marked, { unroutedNets: ["y[3]"] });
  assert.deepEqual(bus.hiddenOutputBits, { y: [5, 4, 2, 0] });
  assert.deepEqual(outputs(bus)[0].outputCoverage.visible, [7, 6, 3, 1]);
  assert.deepEqual(outputs(bus)[0].outputCoverage.driven, [1]);
  assert.deepEqual(bus.unroutedNets, ["y[3]"]);
});

test("legacy, Focused, Search-first and Show Path use unfiltered logical members", () => {
  const graph = fullGraph("module top(input x, output [7:0] y); assign y[1]=x; endmodule");
  const missing = byBit(graph, 5).id;
  assert.equal(outputs(queryNetlistView(graph, { mode: "whole", preserveLegacyProjection: true }).visibleGraph).length, 8);
  assert.deepEqual(implicit(queryNetlistView(graph, { mode: "focused", rootNodeIds: [missing] }).visibleGraph), ["y[5]"]);
  assert.equal(queryNetlistView(graph, { mode: "search-first" }).visibleGraph.nodes.length, 0);
  const { path, visibleGraph } = queryNetlistView(graph,
    { mode: "whole", showPath: { enabled: true, starts: [], ends: [missing] } });
  assert.equal(path.status, "partial");
  assert.ok(path.reasons.includes("missing-driver"));
  assert.equal(outputs(visibleGraph)[0].id, missing);
  assert.equal(visibleGraph.hiddenOutputBits, undefined);
});

test("a rejected output expression keeps the original connections warning and placeholder graph", () => {
  const graph = fullGraph(`module top(input x, output [7:0] y);
    assign y[1]=x; child bad(.Y({y[3], 1'b0}));
    endmodule module child(output [1:0] Y); endmodule`);
  const displayGraph = wholeBus(graph);
  assert.equal(implicit(displayGraph).length, 7);
  const log = createProcessLog(), report = createCellRecognitionReporter();
  const write = (level, phase, message, details) => log.append({ level, phase, message, details });
  for (const requestId of [1, 2]) report(write, graph, { displayGraph, requestId, side: "right" });
  assert.equal(log.entries().length, 1);
  const { details } = JSON.parse(log.toJsonLines());
  assert.equal(details.code, "netlist.connections-partial");
  assert.equal(details.operation, "netlist.connections.resolve");
  assert.equal(details.side, "right");
  assert.equal(details.count, 8);
  const rejected = details.diagnostics.find(item => item.code === "invalid-output-connection");
  assert.deepEqual([rejected.instance, rejected.pin, rejected.span.line], ["bad", "Y", 2]);
  assert.doesNotThrow(() => createCellRecognitionReporter()(() => { throw new Error("sink failed"); }, graph));
});
