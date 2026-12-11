import test from "node:test";
import assert from "node:assert/strict";
import { providerModuleToIr, providerDesignToDocument, providerModuleGraphOverrides, mergeProviderGraphOverrides } from "../../src/domains/netlist/provider_ir_adapter.js";
import { ProviderDtoError } from "../../src/contracts/data_provider.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildModuleFullGraph } from "../../src/app/moduleWorkspace.js";
import { createModuleConnectionResolver } from "../../src/netlist/connection_resolver.js";
import { createModuleParameterEnvironment } from "../../src/netlist/parameter_occurrence.js";

const identity = (canonicalId, escaped = false) => ({ canonicalId, displayName: escaped ? `\\${canonicalId} ` : canonicalId, escaped });
const reference = (canonicalId, left, right, escaped = false) => ({ kind: "reference", ...identity(canonicalId, escaped),
  signalSpan: left === undefined ? null : { signalId: canonicalId, left, right: right ?? left } });
const port = (name, direction, range = null, escaped = false) => ({ ...identity(name, escaped), direction, range, signalSpan: null });
const pin = (name, direction, range = null) => ({ ...identity(name), direction, range });

function graphs() {
  const child = { ...identity("child"), designId: "chip", sourceRevision: 7, occurrencePath: [],
    parameterBinding: [{ ...identity("WIDTH"), value: 4 }],
    ports: [port("A", "input", { msb: 3, lsb: 0 }), port("Y", "output", { msb: 3, lsb: 0 })], nets: [], cells: [], connections: [],
    assigns: [{ ...identity("alias"), lhs: reference("Y"), rhs: reference("A") }], diagnostics: [] };
  const top = { ...identity("top"), designId: "chip", sourceRevision: 7, occurrencePath: [], parameterBinding: [],
    ports: [port("a", "input", { msb: 3, lsb: 0 }), port("y", "output", { msb: 3, lsb: 0 }), port("sig[3:0]", "input", null, true)],
    nets: [], cells: [{ ...identity("u/add[0]", true), type: "child", moduleName: "child", isHinst: true,
      parameterBinding: [{ ...identity("WIDTH"), value: 4 }], pins: [pin("A", "input", { msb: 3, lsb: 0 }), pin("Y", "output", { msb: 3, lsb: 0 })] }],
    connections: [{ cellId: "u/add[0]", pinId: "A", signal: { kind: "concat", items: [reference("a", 3, 2), { kind: "constant", bits: "01" }] } },
      { cellId: "u/add[0]", pinId: "Y", signal: reference("y") }], assigns: [], diagnostics: [] };
  return [top, child];
}

const info = { designId: "chip", sourceRevision: 7, topModules: ["top"], moduleCount: 2, updatedAt: "2026-12-11T00:00:00Z" };

function topology(graph) {
  return { nodes: graph.nodes.map(node => ({ id: node.id, kind: node.kind, gateKind: node.gateKind })).sort((a, b) => a.id.localeCompare(b.id)),
    edges: graph.edges.map(edge => ({ source: edge.source, target: edge.target, sourcePin: edge.sourcePin, targetPin: edge.targetPin, net: edge.net }))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) };
}

test("Provider DTO to IR preserves parameters, structural concat, ranges, escaped scalar names and immutable inputs", () => {
  const values = graphs(), before = JSON.stringify(values);
  const module = providerModuleToIr(values[0]);
  assert.equal(module.name, "top");
  assert.equal(module.ports[2].name, "sig[3:0]");
  assert.equal(module.ports[2].escaped, true);
  assert.equal(module.ports[2].range, undefined);
  assert.equal(module.cells[0].instance, "u/add[0]");
  assert.equal(module.cells[0].parameterBinding[0].value, 4);
  assert.deepEqual(module.cells[0].parameterOverrides.entries[0].expression, { kind: "literal", text: "4" });
  assert.equal(module.cells[0].pins[0].connection.kind, "concat");
  assert.equal(module.cells[0].pins[0].connection.items[0].rootName, "a");
  assert.deepEqual(module.cells[0].pins[0].connection.items[0].selector, { kind: "range", left: 3, right: 2 });
  assert.equal(module.cells[0].pins[0].connection.items[1].text, "2'b01");
  assert.throws(() => { module.cells[0].pins.push({}); }, TypeError);
  assert.equal(JSON.stringify(values), before);
  assert.equal(Object.isFrozen(values[0]), false);
});

test("Provider design flows through the real buildModuleFullGraph with the same topology as equivalent structural Verilog", () => {
  const source = `module child #(parameter WIDTH=4)(input [WIDTH-1:0] A, output [WIDTH-1:0] Y);
      assign Y=A;
    endmodule
    module top(input [3:0] a, output [3:0] y, input \\sig[3:0] );
      child #(.WIDTH(4)) \\u/add[0] (.A({a[3:2],2'b01}), .Y(y));
    endmodule`;
  const parsed = parseVerilog(source), document = providerDesignToDocument(info, graphs());
  for (const name of ["top", "child"]) {
    const expected = buildModuleFullGraph({ module: parsed.modules.find(module => module.name === name), moduleLibrary: parsed.modules, connectionMode: "bits" });
    const actual = buildModuleFullGraph({ module: document.model.modules.find(module => module.name === name), moduleLibrary: document.model.modules, connectionMode: "bits" });
    assert.deepEqual(topology(actual), topology(expected));
  }
  assert.equal(document.documentId, "provider:chip");
  assert.equal(document.sourceRevision, 7);
  assert.equal(document.model.provider.moduleCount, 2);
  assert.equal(document.model.modules[0].cells[0].pins[0].direction, "input");
});

test("source pin facts use existing graph overrides and explicit user directions win without mutating either input", () => {
  const dto = graphs()[0];
  dto.cells[0].isHinst = false;
  dto.cells[0].type = "PrivateUnknownCell";
  dto.cells[0].moduleName = null;
  dto.cells[0].pins[0].canonicalId = dto.cells[0].pins[0].displayName = "ALPHA";
  dto.cells[0].pins[1].canonicalId = dto.cells[0].pins[1].displayName = "OMEGA";
  dto.connections[0].pinId = "ALPHA"; dto.connections[1].pinId = "OMEGA";
  const manual = { cellPinDirections: { "u/add[0]": { ALPHA: "unknown" } }, unroutedNets: ["a"] };
  const before = JSON.stringify([dto, manual]);
  const overrides = providerModuleGraphOverrides(dto, manual);
  assert.equal(overrides.cellPinDirections["u/add[0]"].ALPHA, "unknown");
  assert.equal(overrides.cellPinDirections["u/add[0]"].OMEGA, "output");
  const module = providerModuleToIr(dto);
  const graph = buildModuleFullGraph({ module, graphOverrides: mergeProviderGraphOverrides(module, null) });
  const cell = graph.nodes.find(node => node.ref?.instance === "u/add[0]" || node.ref?.name === "u/add[0]");
  assert.ok(cell);
  assert.equal(cell.pinDirections.ALPHA.direction, "input");
  assert.equal(cell.pinDirections.OMEGA.direction, "output");
  assert.equal(JSON.stringify([dto, manual]), before);
  assert.throws(() => { overrides.cellPinDirections["u/add[0]"].OMEGA = "input"; }, TypeError);
  assert.equal(mergeProviderGraphOverrides(module, manual).cellPinDirections["u/add[0]"].ALPHA, "unknown");
  assert.ok(Object.isFrozen(module.providerGraphOverrides.cellPinDirections["u/add[0]"]));
  assert.equal(mergeProviderGraphOverrides({}, manual), manual);
});

test("repeat connections and negative/boolean bound parameters match the existing structural resolver AST", () => {
  const dto = graphs()[0];
  dto.parameterBinding = [{ ...identity("NEG"), value: -3 }, { ...identity("EN"), value: true }];
  dto.connections[0].signal = { kind: "repeat", count: 2, item: reference("a", 1, 0) };
  const module = providerModuleToIr(dto), resolver = createModuleConnectionResolver(module);
  const sequence = resolver.getPinSequence(module.cells[0].pins[0]);
  assert.equal(sequence.kind, "repeat");
  assert.equal(sequence.width, 4);
  assert.equal(createModuleParameterEnvironment(module).resolve("NEG").value, -3);
  assert.equal(createModuleParameterEnvironment(module).resolve("EN").value, 1);
});

test("Provider assigns retain their explicit alias structure and unconnected pins stay empty", () => {
  const dto = graphs()[1];
  const module = providerModuleToIr(dto);
  assert.equal(module.assigns[0].canonicalId, "alias");
  assert.equal(module.assigns[0].lhsConnection.rootName, "Y");
  const top = graphs()[0]; top.connections[1].signal = null;
  const pin = providerModuleToIr(top).cells[0].pins[1];
  assert.equal(pin.net, "");
  assert.equal(pin.connection, undefined);
});

test("design assembly rejects mixed versions/designs, duplicate module IDs and illegal DTOs with original contract diagnostics", () => {
  for (const [modify, path] of [
    [values => { values[1].sourceRevision = 8; }, "$.modules[1].sourceRevision"],
    [values => { values[1].designId = "another"; }, "$.modules[1].designId"],
    [values => { values.push(values[0]); }, "$.modules[2].canonicalId"]
  ]) {
    const values = graphs(); modify(values);
    assert.throws(() => providerDesignToDocument(info, values), error => error instanceof ProviderDtoError && error.path === path);
  }
  assert.throws(() => providerModuleToIr({}), error => error.code === "provider.invalid-dto" && error.path === "$.result.canonicalId");
  assert.throws(() => providerDesignToDocument(info, []), error => error.path === "$.modules");
  assert.throws(() => providerDesignToDocument(info, new Array(1)), error => error.path === "$.modules[0]");
});

test("lazy assembly retains unloaded design metadata without fabricating child module bodies", () => {
  const document = providerDesignToDocument(info, [graphs()[0]], { documentId: "document:primary", name: "Live Mock" });
  assert.equal(document.documentId, "document:primary");
  assert.equal(document.model.modules.length, 1);
  assert.equal(document.model.provider.moduleCount, 2);
  assert.equal(document.model.modules[0].cells[0].type, "child");
  assert.equal(document.model.modules[0].cells[0].isHinst, true);
  assert.equal(document.source.name, "Live Mock");
});
