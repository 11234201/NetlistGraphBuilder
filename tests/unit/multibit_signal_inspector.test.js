import assert from "node:assert/strict";
import test from "node:test";
import { inspectGraphNet, inspectGraphNode, inspectGraphPortGroup } from "../../src/analysis/graphInspector.js";
import { createNetlistNetInspection, createNetlistNodeInspection } from "../../src/app/netlist_object_inspection.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { applyWorkspaceGraphTransforms, buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { renderObjectDetails } from "../../src/ui/objectDetailsPanel.js";

function build(source, connectionMode = "bus") {
  const module = parseVerilog(source).modules[0];
  return buildWorkspaceGraph(module, { connectionMode });
}

const pinRows = inspection => inspection.pinSignals.map(({ pin, name, width }) => [pin, name, width]);
const cell = graph => graph.nodes.find(node => node.kind === "cell");
const attributes = html => html.split("data-object-attributes")[1].split("data-object-analysis")[0];

test("pin signals show actual operand widths independently of evaluation or output width in Buses and Bits", () => {
  for (const [operator, width] of [["==", 1], ["+", 9], ["*", 12], ["<<", 8], ["&", 8]]) {
    for (const mode of ["bus", "bits"]) {
      const result = width === 1 ? "" : "[" + (width - 1) + ":0]";
      const graph = build("module t(input [0:7] a, input [5:2] b, output " + result +
        " y); assign y=a" + operator + "b; endmodule", mode);
      const before = structuredClone(graph);
      const inspection = inspectGraphNode(graph, cell(graph));
      assert.deepEqual(pinRows(inspection), [["A", "a[0:7]", 8], ["B", "b[5:2]", 4], ["Y", "y" + result, width]]);
      const html = renderObjectDetails(inspection);
      assert.equal(html.match(/data-inspector-signals/g).length, 1);
      assert.match(html, /8 bits.*a\[0:7\][\s\S]*4 bits.*b\[5:2\]/);
      assert.match(attributes(html), /data-pin-table-host/);
      assert.doesNotMatch(attributes(html), /data-inspector-signals/);
      const active = renderObjectDetails(inspection, { activeTab: "attributes" });
      assert.equal(active.match(/data-inspector-signals/g).length, 1);
      assert.match(attributes(active), /8 bits.*a\[0:7\][\s\S]*4 bits.*b\[5:2\]/);
      assert.match(attributes(html), /Inference details/);
      assert.deepEqual(graph, before);
    }
  }
});

test("direct assignments keep their own target through grouping without renaming nested or resized results", () => {
  for (const mode of ["bus", "bits"]) {
    const outputs = (rhs, output = "[0:7] y", lhs = "y") => {
      const graph = build("module t(input [7:0] a,b,output " + output + "); assign " + lhs + "=" + rhs + "; endmodule", mode);
      return graph.nodes.filter(node => node.kind === "cell").map(node => pinRows(inspectGraphNode(graph, node)).at(-1));
    };
    assert.deepEqual(outputs("((a+b))"), [["Y", "y[0:7]", 8]]);
    assert.deepEqual(outputs("(a==b)", "y"), [["Y", "y", 1]]);
    assert.deepEqual(outputs("a+b", "[0:7] \\q[5] ", "\\q[5] "), [["Y", "\\q[5] [0:7]", 8]]);
    const nested = outputs("~(a+b)");
    assert.match(nested[0][1], /^n\w+\[7:0\]$/);
    assert.deepEqual(nested[1], ["Y", "y[0:7]", 8]);
    assert.match(outputs("a+b", "[3:0] y")[0][1], /^n\w+\[7:0\]$/);
  }
});

test("a bit assignment never borrows the range of a similarly spelled escaped vector", () => {
  const graph = build("module t(input [3:0] a,b,output [7:0] y,output [2:0] \\y[7] );" +
    "assign y[7]=a==b; assign \\y[7] = a[2:0]; endmodule");
  assert.deepEqual(pinRows(inspectGraphNode(graph, cell(graph))).at(-1), ["Y", "y[7]", 1]);
});

test("a concatenated escaped operand retains its spelling on range selections and individual wires", () => {
  const source = "module t(input [0:7] \\a<0> ,input [0:7] b,output y);assign y={\\a<0> ,b}==b;endmodule";
  const bus = inspectGraphNet(build(source), "a<0>[0:7]", { signalRange: { signalId: "a<0>", left: 0, right: 7 } });
  assert.deepEqual(bus.signal, { name: "\\a<0> [0:7]", width: 8 });
  const bit = inspectGraphNet(build(source, "bits"), "a<0>[0]");
  assert.deepEqual(bit.signal, { name: "\\a<0> [0]", width: 1 });
  assert.equal(bit.connections[0].netTarget.name, "a<0>[0]");
});

test("select pins, slices, replications and sized constants keep their own names and widths", () => {
  const mux = build("module m(input s,input [7:0] a,input [3:0] b,output [3:0] y); assign y=s?a[6:3]:{2{b[1:0]}}; endmodule");
  assert.deepEqual(pinRows(inspectGraphNode(mux, cell(mux))), [
    ["S", "s", 1], ["T", "a[6:3]", 4], ["F", "{2{b[1:0]}}", 4], ["Y", "y[3:0]", 4]
  ]);
  const literal = build("module m(input [7:0] a,output y); assign y=a==8'd2; endmodule");
  assert.deepEqual(inspectGraphNet(literal, "8'd2").signal, { name: "8'd2", width: 8 });
  assert.deepEqual(pinRows(inspectGraphNode(literal, cell(literal)))[1], ["B", "8'd2", 8]);
  const instance = build("module t(input [7:0] a,output y); CUSTOM_MACRO u(.A(a),.B(8'd2),.C(a[1]),.Y(y)); endmodule");
  assert.deepEqual(inspectGraphNet(instance, "8'd2").signal, { name: "8'd2", width: 8 });
  assert.deepEqual(pinRows(inspectGraphNode(instance, cell(instance))).slice(1, 3), [["B", "8'd2", 8], ["C", "a[1]", 1]]);
  const simple = build("module t(input [7:0] a,output y); EQ u(.A(a),.B(8'd2),.Y(y)); endmodule");
  assert.equal(cell(simple).pinEndpoints, undefined);
  assert.deepEqual(pinRows(inspectGraphNode(simple, cell(simple))), [["A", "a[7:0]", 8], ["B", "8'd2", 8], ["Y", "y", 1]]);
});

test("legacy net-only pins and structured literals keep their connected widths in both modes", () => {
  const module = parseVerilog("module t(input [7:0] a,output y); CUSTOM_MACRO u(.A(a),.B(8'd2),.Y(y)); endmodule").modules[0];
  const [a, b] = module.cells[0].pins;
  delete a.reference;
  delete b.reference;
  b.connection = { kind: "literal", text: "8'd2" };
  for (const connectionMode of ["bus", "bits"]) {
    const graph = buildWorkspaceGraph(module, { connectionMode });
    assert.deepEqual(pinRows(inspectGraphNode(graph, cell(graph))), [["A", "a[7:0]", 8], ["B", "8'd2", 8], ["Y", "y", 1]]);
  }
  const constants = build("module t(output y); EQ u(.A(8'd1),.B(8'd2),.Y(y)); endmodule");
  assert.deepEqual(pinRows(inspectGraphNode(constants, cell(constants))).at(-1), ["Y", "y", 1]);
});

test("explicit cells with and without operator profiles use raw pins, including an unresolved selection", () => {
  for (const type of ["OP_EQ", "EQ", "CUSTOM_MACRO"]) {
    const graph = build("module t(input [7:0] a, input [3:0] b,output y); " + type +
      " u(.A({a[3:2],b[1:0]}),.B(b),.Y(y)); endmodule");
    assert.deepEqual(pinRows(inspectGraphNode(graph, cell(graph))),
      [["A", "{a[3:2], b[1:0]}", 4], ["B", "b[3:0]", 4], ["Y", "y", 1]]);
  }
  const graph = build("module t(input [7:0] a, input [3:0] b,output y); CUSTOM_MACRO u(.A(a[31:24]),.B(b),.Y(y)); endmodule");
  const inspection = inspectGraphNode(graph, cell(graph));
  assert.deepEqual(pinRows(inspection)[0], ["A", "a[31:24]", null]);
  assert.match(attributes(renderObjectDetails(inspection, { activeTab: "attributes" })), /Unknown.*a\[31:24\]/);
});

test("whole buses, their ports, selected subranges and individual bits expose the selected signal in Attributes", () => {
  const source = "module t(input [63:0] data, input [63:0] mask, output [63:0] y);\n" +
    ' // net: data, type = attr, bus_tag = "keep"\n wire [63:0] data;\n assign y=data^mask; endmodule';
  const graph = build(source);
  const net = inspectGraphNet(graph, "data");
  const group = inspectGraphPortGroup(graph, "data", "input");
  for (const inspection of [group, net]) {
    assert.deepEqual(inspection.signal, { name: "data[63:0]", width: 64 });
    const html = renderObjectDetails(inspection);
    assert.match(html.split("</header>")[0], /Width<\/dt><dd><code>64 bits/);
    assert.match(attributes(html), /data\[63:0\].*64 bits/);
    assert.doesNotMatch(attributes(html), /No attributes on this object/);
  }
  assert.match(attributes(renderObjectDetails(net)), /bus_tag.*keep/);
  assert.equal(net.definitionPresentation, undefined);
  const slice = inspectGraphNet(graph, "data[15:8]", { signalRange: { signalId: "data", left: 15, right: 8 } });
  assert.deepEqual(slice.signal, { name: "data[15:8]", width: 8 });
  const bit = inspectGraphNet(build(source, "bits"), "data[10]");
  assert.deepEqual(bit.signal, { name: "data[10]", width: 1 });
  assert.match(attributes(renderObjectDetails(bit)), /1 bit</);
});

test("a compact slice remains independently selectable from its full-width trunk with either edge order", () => {
  const full = build("module t(input [65535:0] data,input [32767:0] b,output y); assign y=data[65535:32768]==b; endmodule");
  const visible = applyWorkspaceGraphTransforms(full, { useFanoutHubs: false });
  const before = structuredClone(visible);
  for (const graph of [visible, { ...visible, edges: visible.edges.toReversed(), nodes: visible.nodes.toReversed() }]) {
    const display = projectNetlistBuses(graph, full);
    const branch = display.edges.find(edge => edge.target === cell(full).id && edge.targetPin === "A");
    assert.equal(branch.net, "data[65535:32768]");
    assert.deepEqual(inspectGraphNet(full, branch.net).signal, { name: "data[65535:32768]", width: 32768 });
    assert.equal(inspectGraphNet(full, "data").signal.width, 65536);
    assert.ok(display.edges.length <= 4);
  }
  assert.deepEqual(visible, before);
});

test("compact instance connections keep a single range suffix and use the selected width", () => {
  const graph = build("module t(input [65535:0] a, input [32767:0] b,output y); " +
    "CUSTOM_MACRO cmp(.A(a[65535:32768]),.B(b),.Y(y)); endmodule");
  assert.deepEqual(pinRows(inspectGraphNode(graph, cell(graph)))[0], ["A", "a[65535:32768]", 32768]);
  const direct = build("module t(input [32767:0] a,b,output y); wire [65535:0] c; " +
    "BUF u(.A(a),.Y(c[65535:32768])); assign y=c[65535:32768]==b; endmodule");
  assert.deepEqual(inspectGraphNet(direct, "c[65535:32768]").signal, { name: "c[65535:32768]", width: 32768 });
});

test("Join and Split selections report actual signals without replacing navigation or exposing generated net IDs as names", () => {
  const full = build("module t(input [7:0] a,input [3:0] b,output y); assign y={a[7:6],a[2:1]}==b; endmodule");
  const display = projectNetlistBuses(full);
  const details = {};
  const inspect = createNetlistNetInspection({
    readGraph: () => full, readDisplayGraph: () => display, readDetails: () => details,
    readOptions: () => ({}), onSelection() {}, logBusTrunkInspectionFailure: assert.fail
  });
  for (const [kind, expected] of [["join", /\{a\[7:6\], a\[2:1\]\}.*4 bits/], ["split", /a\[7:0\].*8 bits/]]) {
    const trunk = display.edges.find(edge => edge.syntheticNet && edge.net.startsWith("bus-" + kind));
    if (kind === "split") {
      assert.equal(trunk.label, "a[7:0]");
      assert.deepEqual(trunk.logicalSignalRange, { signalId: "a", left: 7, right: 0 });
    } else assert.equal(trunk.logicalSignalRange, undefined);
    inspect(trunk.net);
    assert.match(attributes(details.innerHTML), expected);
    assert.doesNotMatch(attributes(details.innerHTML), /bus-(split|join):/);
    assert.ok(details.innerHTML.includes('data-bus-mapping="' + kind + '"'));
  }
});

test("escaped pin and wire names keep display spelling, safe HTML and canonical lookup", () => {
  const graph = build("module t(input [0:7] \\pin<&> ,b,output y); assign y=\\pin<&> ==b; endmodule");
  const wire = inspectGraphNet(graph, "pin<&>");
  assert.equal(wire.connections[0].netTarget.name, "pin<&>");
  for (const inspection of [wire, inspectGraphNode(graph, cell(graph))]) {
    const html = renderObjectDetails(inspection, { activeTab: "attributes" });
    assert.match(attributes(html), /\\pin&lt;&amp;&gt; \[0:7\]/);
    assert.doesNotMatch(html, /pin<&>/);
  }
});

test("pin summary failure keeps original connections, deduplicates per cell and side, and recovers without log noise", () => {
  const graph = build("module t(input [7:0] a,b,output y,z); assign y=a==b; assign z=a!=b; endmodule");
  const [node, other] = graph.nodes.filter(item => item.kind === "cell");
  const facts = graph.signalConnections, reports = [];
  let failure = new Error("Missing signal facts", { cause: new Error("original") });
  Object.defineProperty(graph, "signalConnections", { get() { if (failure) throw failure; return facts; } });
  const inspect = createNetlistNodeInspection({ readGraph: () => graph, readHierarchyContext: () => null,
    reportFailure(details) { reports.push(details); throw new Error("unavailable sink"); } });
  for (const side of ["left", "left", "right"]) {
    const result = inspect(node, side);
    assert.ok(result.connections.some(item => item.pin === "A" && item.net === "a"));
    assert.equal(result.pinSignals, undefined);
  }
  assert.deepEqual(reports.map(item => item.side), ["left", "right"]);
  assert.equal(reports[0].error, failure);
  assert.equal(reports[0].code, "netlist.pin-signals-unavailable");
  assert.equal(reports[0].operation, "netlist.inspector.pin-signals");
  assert.equal(reports[0].moduleName, "t");
  assert.equal(reports[0].nodeId, node.id);
  inspect(other, "left");
  inspect(node, "left");
  assert.deepEqual(reports.map(item => item.nodeId), [node.id, node.id, other.id]);
  failure = null;
  assert.equal(inspect(node, "left").pinSignals[0].width, 8);
  failure = Object.assign(new Error("cancelled"), { name: "AbortError" });
  inspect(node, "left");
  assert.equal(reports.length, 3);
  failure = new Error("new failure");
  inspect(node, "left");
  inspect(other, "left");
  assert.equal(reports.length, 4);
  assert.equal(reports.at(-1).error, failure);
});
