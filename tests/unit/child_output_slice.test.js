import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { inspectGraphNode } from "../../src/analysis/graphInspector.js";
import { createCellRecognitionReporter } from "../../src/app/cell_recognition_log.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { mergeNetlistSources } from "../../src/domains/netlist/design_merge.js";
import { buildModuleConnectivityTemplates } from "../../src/domains/netlist/hierarchy_connectivity.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { resolveStepIntoPinTarget } from "../../src/domains/netlist/pin_hierarchy_jump.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const sources = await Promise.all(["input", "output"].map(async direction => {
  const name = `child_y_${direction}.v`;
  return { name, text: await readFile(new URL(`../fixtures/multibit/${name}`, import.meta.url), "utf8") };
}));
const lowByte = Array.from({ length: 8 }, (_, bit) => `y[${bit}]`);

test("a full-width child output drives only the connected top byte in all three encodings", async () => {
  for (const suffix of ["direct", "concat", "via_wire"]) {
    const file = new URL(`../fixtures/multibit/partial_output_${suffix}.v`, import.meta.url);
    const { modules } = parseVerilog(await readFile(file, "utf8"));
    const graph = buildWorkspaceGraph(modules[0], { moduleLibrary: modules });
    const child = graph.nodes.find(node => node.kind === "cell");
    const pins = child.portDescriptors.filter(pin => pin.rawPin === "y");
    const width = suffix === "direct" ? 8 : 16;
    assert.equal(pins.length, width);
    assert.ok(pins.every(pin => pin.direction === "output" && pin.formalWidth === 16 && pin.actualWidth === width));
    const ports = new Map(graph.nodes.filter(node => node.kind === "output").map(node => [node.id, node.ref.name]));
    assert.equal(ports.size, 16);
    const targets = graph.edges.filter(edge => edge.source === child.id).map(edge => ports.get(edge.target));
    assert.deepEqual(targets.sort(), lowByte, suffix);
    const missing = graph.diagnostics.filter(d => d.code === "net-unresolved-driver").map(d => d.net);
    assert.deepEqual(missing.sort(), Array.from({ length: 8 }, (_, bit) => `y[${bit + 8}]`).sort(), suffix);
  }
});

test("a child pin spanning another output and half a top port follows its own file's declaration", async () => {
  const { model } = mergeNetlistSources(sources);
  const before = structuredClone(model);
  const templates = buildModuleConnectivityTemplates(model);
  for (const direction of ["input", "output"]) {
    const file = `child_y_${direction}.v`;
    const local = name => model.modules.find(m => m.sourceFile === file && m.originalName === name);
    const module = local("top"), child = local("module_a");
    const driven = direction === "output";
    const target = resolveStepIntoPinTarget(templates, { moduleName: module.name }, "a", "y", "y{0}");
    assert.deepEqual([target.moduleName, target.direction, target.portNet], [child.name, direction, "y[0]"]);
    for (const connectionMode of ["bus", "bits"]) {
      const { graph, fullGraph } = await buildModuleWorkspace({
        module, moduleLibrary: model.modules, layoutProvider: getLayoutProvider(),
        viewMode: "focused", focusedRootNodeIds: ["cell:a"], presentationPolicy: { connectionMode }
      });
      const a = graph.nodes.find(n => n.id === "cell:a");
      assert.equal(a.navigationTarget.id, child.name);
      assert.deepEqual(a.pinDirections.y, { direction, source: "module-definition", moduleName: child.name });
      assert.ok(a.ports.length && a.ports.every(port => port.side === (driven ? "right" : "left")));
      const inspection = inspectGraphNode(fullGraph, fullGraph.nodes.find(n => n.id === a.id));
      assert.equal(inspection.pinSignals[0].direction, direction);
      assert.deepEqual(graph.nodes.filter(n => n.kind === "implicit").map(n => n.label).sort(), driven ? [] : lowByte);
      assert.deepEqual(fullGraph.signalConnections.conflicts, driven
        ? [{ signalId: "b_out", left: 0, right: 7, driverCount: 2 }] : []);
      const toOutput = fullGraph.edges.filter(e => e.target.startsWith("output:") && lowByte.includes(e.net));
      assert.deepEqual(toOutput.map(e => e.net).sort(), lowByte);
      assert.ok(toOutput.every(e => driven ? e.source === a.id : e.source.startsWith("implicit:")));
    }
  }
  assert.deepEqual(model, before);
});

test("undriven output bits identify the connected child input in Diagnostics and the scoped JSONL warning", () => {
  const document = mergeNetlistSources(sources);
  const moduleLibrary = document.model.modules;
  const module = moduleLibrary.find(m => m.originalName === "top" && m.sourceFile === sources[0].name);
  const graph = buildWorkspaceGraph(module, { moduleLibrary });
  const missing = graph.diagnostics.filter(d => d.code === "net-unresolved-driver");
  assert.equal(missing.length, 16);
  assert.deepEqual(missing.filter(d => d.moduleInput).map(d => d.net).sort(), lowByte);
  const input = missing.find(d => d.net === "y[0]");
  assert.match(input.message, /a\.y.*input/);
  const child = moduleLibrary.find(m => m.originalName === "module_a" && m.sourceFile === sources[0].name);
  assert.deepEqual(input.moduleInput, { instance: "a", pin: "y", direction: "input",
    moduleName: child.name, fileName: child.sourceFile, portSpan: child.ports[0].span });
  assert.equal(input.moduleInput.portSpan.line, 8);
  assert.equal(input.span.line, 4);
  const log = createProcessLog(), report = createCellRecognitionReporter();
  const write = (level, phase, message, details) => log.append({ level, phase, message, details });
  for (const requestId of [1, 2]) report(write, graph, { document, requestId, side: "left" });
  assert.equal(log.entries().length, 1);
  const { details } = JSON.parse(log.toJsonLines());
  assert.equal(details.code, "netlist.connections-partial");
  assert.equal(details.operation, "netlist.connections.resolve");
  assert.equal(details.side, "left");
  assert.equal(details.moduleName, module.name);
  assert.deepEqual(details.diagnostics.find(d => d.net === "y[0]").moduleInput, input.moduleInput);
});

test("the diagnostic samples a stable formal input and ignores unrelated or inferred loads", () => {
  const instances = ["reader z(.Y(y));", "reader a(.Y(y));", "reader r(.Y(internal));", "unknown u(.D(other),.Z());"];
  for (const order of [instances, instances.toReversed()]) {
    const { modules } = parseVerilog(`module top(output y, other); wire internal;
${order.join("\n")}
endmodule
module reader(Y);
  input Y;
endmodule`);
    const graph = buildWorkspaceGraph(modules[0], { moduleLibrary: modules });
    const warnings = graph.diagnostics.filter(d => d.code === "net-unresolved-driver");
    assert.deepEqual(warnings.map(d => d.net).sort(), ["internal", "other", "y"]);
    assert.deepEqual(warnings.filter(d => d.moduleInput).map(d => [d.net, d.moduleInput.instance, d.moduleInput.pin]),
      [["y", "a", "Y"]]);
    const warning = warnings.find(d => d.moduleInput);
    assert.equal(warning.span.line, order.indexOf(instances[1]) + 2);
    assert.equal(warning.moduleInput.portSpan.line, 8);
  }
});

test("the bounded warning sample retains a child input even after many unconnected high bits", () => {
  const { modules } = parseVerilog(`module top(output [63:0] y); reader a(.Y(y[7:0])); endmodule
    module reader(input [7:0] Y); endmodule`);
  const graph = buildWorkspaceGraph(modules[0], { moduleLibrary: modules });
  const log = createProcessLog();
  createCellRecognitionReporter()((level, phase, message, details) => log.append({ level, phase, message, details }), graph);
  const { details } = JSON.parse(log.toJsonLines());
  assert.equal(details.truncated, true);
  assert.equal(details.count, 64);
  assert.equal(details.diagnostics.length, 20);
  assert.ok(details.diagnostics.some(d => d.moduleInput?.instance === "a"));
});

test("a shared output with a real driver stays driven regardless of instance order", () => {
  const instances = ["driver a(.Y(y[7:0]));", "reader b(.Y(y[7:0]));"];
  for (const order of [instances, instances.toReversed()]) {
    const { modules } = parseVerilog(`module top(output [15:0] y); ${order.join(" ")} endmodule
      module reader(Y); input [7:0] Y; endmodule
      module driver(Y); output [7:0] Y; endmodule`);
    const graph = buildWorkspaceGraph(modules[0], { moduleLibrary: modules });
    const loads = graph.edges.filter(edge => edge.target === "cell:b");
    assert.equal(loads.length, 8);
    assert.ok(loads.every(edge => edge.source === "cell:a"));
    assert.ok(graph.diagnostics.every(d => !d.moduleInput && !lowByte.includes(d.net)));
  }
});
