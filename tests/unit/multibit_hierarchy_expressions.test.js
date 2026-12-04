import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { analyzeHierarchicalCone, buildModuleConnectivityTemplates, getOccurrenceConnectivityTemplate,
  projectHierarchicalRenderGraph } from "../../src/domains/netlist/hierarchy_connectivity.js";

const hierarchySource = `module top(a,b,s,y,unused);
  input [7:0] a; input [7:0] b; input s; input unused; output [7:0] y;
  wire [7:0] mid;
  sub u_sub(.a(a[7:0]),.b(b[7:0]),.s(s),.y(mid[7:0]));
  assign y[7:0]=mid[7:0]; endmodule
  module sub(a,b,s,y);
  input [7:0] a; input [7:0] b; input s; output [7:0] y;
  assign y[7:0]=s?a[7:0]:b[7:0]; endmodule`;
const expressionCells = template => template.cells.filter(cell => cell.operatorInfo?.origin === "expression");

test("sample07 child ternary has real synthetic input directions and crosses its occurrence to a/b/s", () => {
  const design = parseVerilog(hierarchySource), original = JSON.stringify(design);
  const templates = buildModuleConnectivityTemplates(design), [mux] = expressionCells(templates.get("sub"));
  assert.equal(mux.operatorInfo.family, "MUX"); assert.equal(mux.semantics.source, "expression");
  assert.ok(mux.pins.every(pin => pin.directionVerified));
  assert.deepEqual(new Set(mux.pins.filter(pin => pin.direction === "input").map(pin => pin.name)), new Set(["S", "T", "F"]));
  const result = analyzeHierarchicalCone(design, { rootModuleName: "top", moduleName: "sub", occurrencePath: ["u_sub"], kind: "net", localId: "y[0]" },
    { templates, direction: "fanin", faninDepth: 1 });
  const roots = result.nodes.filter(node => !node.occurrencePath.length).map(node => node.localId);
  assert.ok(roots.includes("a[0]") && roots.includes("b[0]") && roots.includes("s"));
  assert.ok(!roots.includes("unused"));
  assert.equal(result.nodes.filter(node => node.operatorInfo?.family === "MUX").length, 1);
  assert.ok(result.links.every(link => link.depth <= 1));
  assert.equal(result.partial, false);
  assert.ok(!result.diagnostics.some(item => /missing|unresolved|unsupported|blackbox/.test(item.code)));
  const rendered = projectHierarchicalRenderGraph(result);
  assert.ok(rendered.nodes.some(node => node.kind === "cell" && node.operatorInfo?.family === "MUX"));
  assert.equal(JSON.stringify(design), original);
});

test("synthetic expression source IDs survive source-line/declaration order changes and real MUX modules cannot hijack them", () => {
  const realMux = "module MUX(input X,output Y);assign Y=X;endmodule\n";
  const first = parseVerilog(realMux + hierarchySource);
  const reordered = parseVerilog("\n\n" + realMux + hierarchySource.replaceAll("input [7:0] a; input [7:0] b;", "input [7:0] b; input [7:0] a;"));
  const get = design => expressionCells(getOccurrenceConnectivityTemplate(buildModuleConnectivityTemplates(design), "top", ["u_sub"]))[0];
  const a = get(first), b = get(reordered);
  assert.equal(a.instance, b.instance);
  assert.equal(a.operatorInfo.source.structuralId, b.operatorInfo.source.structuralId);
  assert.equal(a.childModuleName, null);
  assert.equal(a.semantics.source, "expression");
});

test("expression lowering uses each overridden occurrence width without touching the source child", () => {
  const design = parseVerilog(`module sub #(parameter W=8)(input [W-1:0] a,b,output [W-1:0] y);
    assign y[W-1:0]=(a[W-1:0]+b[W-1:0]);endmodule
    module top(input [3:0] a4,b4,input [5:0] a6,b6,output [3:0] y4,output [5:0] y6);
    sub #(.W(4)) u4(.a(a4),.b(b4),.y(y4));sub #(.W(6)) u6(.a(a6),.b(b6),.y(y6));endmodule`);
  const original = JSON.stringify(design), templates = buildModuleConnectivityTemplates(design);
  assert.equal(expressionCells(getOccurrenceConnectivityTemplate(templates, "top", ["u4"]))[0].operatorInfo.evaluationWidth, 4);
  assert.equal(expressionCells(getOccurrenceConnectivityTemplate(templates, "top", ["u6"]))[0].operatorInfo.evaluationWidth, 6);
  const query = analyzeHierarchicalCone(design, { rootModuleName: "top", occurrencePath: ["u4"], kind: "net", localId: "y[0]" },
    { templates, direction: "fanin", faninDepth: 1 });
  assert.ok(query.nodes.some(node => !node.occurrencePath.length && node.localId === "a4[0]"));
  assert.ok(!query.nodes.some(node => node.localId.startsWith("a6")));
  assert.equal(query.partial, false);
  assert.equal(JSON.stringify(design), original);
});

test("real module and explicit user configuration keep priority for expression-bearing input pins", () => {
  const design = parseVerilog(`module OP_ADD(input [7:0] A,B,output [7:0] Y);assign Y=A;endmodule
    module top(input [7:0] a,b,output [7:0] y);OP_ADD u(.A(a+b),.B(b),.Y(y));endmodule`);
  const templates = buildModuleConnectivityTemplates(design), top = templates.get("top"), actual = top.cellByInstance.get("u");
  assert.equal(actual.childModuleName, "OP_ADD");
  assert.equal(actual.semantics.source, "module-definition");
  assert.equal(expressionCells(top).length, 1);
  assert.ok(expressionCells(top)[0].pins.every(pin => pin.directionVerified));
  const configured = parseVerilog("module t(input [7:0] a,b,output [7:0] y);CUSTOM u(.IN(a+b),.OUT(y));endmodule");
  const configuredTemplate = buildModuleConnectivityTemplates(configured, { cellConfig: { cells: {
    CUSTOM: { gateKind: "BUF", pins: { IN: "input", OUT: "output" } }
  } } }).get("t");
  assert.equal(configuredTemplate.cellByInstance.get("u").semantics.source, "user-config");
  assert.equal(expressionCells(configuredTemplate).length, 1);
});

test("a pin with no input direction evidence remains unverified instead of creating expression cells", () => {
  const design = parseVerilog("module t(input a,b,output y);UNKNOWNTYPE u(.opaque(a+b),.Y(y));endmodule");
  const original = JSON.stringify(design), templates = buildModuleConnectivityTemplates(design), template = templates.get("t");
  assert.equal(expressionCells(template).length, 0);
  const pin = template.cellByInstance.get("u").pins.find(item => item.name === "opaque");
  assert.equal(pin.directionVerified, false); assert.equal(pin.unresolved, true);
  assert.ok(template.diagnostics.some(item => item.code === "expression-pin-direction-unknown" && item.instance === "u" && item.pin === "opaque"));
  const query = analyzeHierarchicalCone(design, { rootModuleName: "t", kind: "net", localId: "y" }, { templates, direction: "fanin" });
  assert.equal(query.partial, true);
  assert.equal(JSON.stringify(design), original);
});

test("a legal instance input expression keeps evaluation width separate from its proven formal resize", () => {
  const design = parseVerilog(`module sub(input [7:0] A,output [7:0] Y);assign Y=A;endmodule
    module top(input [7:0] a,output [7:0] y);sub u(.A(a+1),.Y(y));endmodule`);
  const templates = buildModuleConnectivityTemplates(design), template = templates.get("top");
  const pin = template.cellByInstance.get("u").pins.find(item => item.name === "A");
  assert.equal(pin.actualWidth, 8); assert.equal(pin.formalWidth, 8); assert.ok(pin.childNet);
  const [operator] = expressionCells(template);
  assert.equal(operator.operatorInfo.selfWidth, 32); assert.equal(operator.operatorInfo.evaluationWidth, 32);
  assert.equal(operator.operatorInfo.connectionWidth, 8);
  const query = analyzeHierarchicalCone(design, { rootModuleName: "top", kind: "net", localId: "y" }, { templates, direction: "fanin", faninDepth: 1 });
  assert.equal(query.partial, false);
  assert.ok(!query.diagnostics.some(item => /mismatch|unsupported|unresolved/.test(item.code)));
});

test("logical constant profiles reach initial and derived occurrence resolvers without replacing declared signals", () => {
  const design = parseVerilog("module t(input [7:0] a,output [7:0] y);assign y=LOGICAL_0+a;endmodule");
  const template = buildModuleConnectivityTemplates(design, { operatorProfiles: { logicalConstants: true } }).get("t");
  const [operator] = expressionCells(template);
  assert.equal(operator.operatorInfo.family, "ADD");
  assert.ok(!operator.pins.some(pin => pin.net === "LOGICAL_0"));
  assert.ok(operator.pins.some(pin => pin.net === "1'b0"));
  assert.ok(!template.diagnostics.some(item => item.code === "width-unknown"));
  const declared = parseVerilog("module t(input [7:0] a,output [7:0] y);wire [7:0] LOGICAL_0;assign LOGICAL_0=a;assign y=LOGICAL_0+a;endmodule");
  const actual = buildModuleConnectivityTemplates(declared, { cellConfig: { operatorProfiles: { logicalConstants: true } } }).get("t");
  assert.ok(expressionCells(actual)[0].pins.some(pin => pin.net === "LOGICAL_0"));
});
