import assert from "node:assert/strict";
import test from "node:test";
import { inspectGraphNet, inspectGraphNode, inspectGraphPortGroup } from "../../src/analysis/graphInspector.js";
import { projectConnectionInspection } from "../../src/domains/netlist/connection_inspection.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

function graphOf(source, connectionMode) {
  const { modules } = parseVerilog(source);
  return buildWorkspaceGraph(modules[0], { moduleLibrary: modules, connectionMode, showAliases: false });
}

const query = (graph, signalId, left = 3, right = 0) => inspectGraphNet(graph, signalId, {
  signalRange: { signalId, left, right }, summarizeConnections: true
});
const project = inspection => projectConnectionInspection(inspection).presentation;

function trunkOf(source) {
  const graph = graphOf(`module top(input [3:0] a,b,output [7:0] y); ${source} endmodule`, "bus");
  const display = projectNetlistBuses(graph);
  const trunk = display.edges.find(edge => edge.syntheticNet && edge.label === "y[7:0]");
  assert.ok(trunk?.logicalSignalRange);
  const segment = inspectGraphNet(display, trunk.net);
  const logical = inspectGraphNet(graph, trunk.net, { signalRange: trunk.logicalSignalRange, summarizeConnections: true });
  const before = structuredClone([segment.connections, logical.connections, logical.summary]);
  const result = projectConnectionInspection(segment, { displaySegment: true, logical });
  assert.deepEqual([segment.connections, logical.connections, logical.summary], before);
  assert.equal(result.connections, segment.connections);
  assert.equal(result.summary, segment.summary);
  return { graph, segment, logical, view: result.presentation };
}

test("a Join shows two adjacent terminals separately from the two non-overlapping expression drivers", () => {
  const { graph, view } = trunkOf("assign y[7:4]=a+b; assign y[3:0]=a*b;");
  const header = new Map(view.summary);
  assert.equal(header.get("Display sources"), 1);
  assert.equal(header.get("Display sinks"), 1);
  assert.equal(header.get("Expression drivers"), 2);
  assert.equal(header.has("Drivers"), false);
  assert.equal(view.rows.length, 2);
  assert.equal(view.expressionDrivers.length, 2);
  assert.equal(new Set(view.expressionDrivers.map(row => row.peerTargets[0].id)).size, 2);
  assert.deepEqual(view.expressionDrivers.map(row => row.net).sort(), ["y[3:0]", "y[7:4]"]);
  for (const [left, right] of [[7, 0], [7, 4], [3, 0]]) {
    const { counts, summary, expressionDrivers } = project(query(graph, "y", left, right));
    assert.equal(counts.expressions, left - right === 7 ? 2 : 1);
    assert.equal(counts.drivers, counts.expressions);
    assert.equal(counts.loads, 1);
    assert.equal(counts.conflict, false);
    assert.equal(new Map(summary).has("Driver conflict"), false);
    assert.equal(expressionDrivers.length, 0, "ordinary nets already list their logical drivers");
  }
});

test("a literal fill has no expression target, even on an incomplete trunk", () => {
  const { graph, segment, view } = trunkOf("assign y={a+b,4'b0};");
  assert.equal(view.expressionDrivers.length, 1);
  assert.equal(view.expressionDrivers[0].net, "y[7:4]");
  assert.equal(view.expressionDrivers[0].peerTargets.length, 1);
  assert.equal(view.counts.expressions, 1);
  const low = query(graph, "y");
  assert.equal(project(low).counts.expressions, 0);
  assert.equal(projectConnectionInspection(segment, { displaySegment: true, logical: low })
    .presentation.expressionDrivers.length, 0);
  const unknown = projectConnectionInspection(segment, { displaySegment: true }).presentation;
  assert.equal(unknown.expressionDrivers.length, 0);
  assert.equal(new Map(unknown.summary).has("Expression drivers"), false);
});

for (const mode of ["bus", "bits"]) {
  test(mode + " distinguishes child output conflicts from undriven child inputs", () => {
    for (const direction of ["input", "output"]) {
      const graph = graphOf(`module top(input [3:0] x,output [3:0] y); wire [3:0] m;
        BUF u(.A(x),.Y(m)); child inst(.p({m,y[3:0]})); endmodule
        module child(${direction} [7:0] p); endmodule`, mode);
      const input = direction === "input";
      const m = project(query(graph, "m")), y = project(query(graph, "y"));
      assert.equal(m.counts.drivers, input ? 1 : 2);
      assert.equal(m.counts.loads, input ? 1 : 0);
      assert.equal(m.counts.conflict, !input);
      assert.equal(new Map(m.summary).has("Driver conflict"), !input);
      assert.equal(y.counts.drivers, input ? 0 : 1);
      assert.equal(y.counts.loads, input ? 2 : 1);
      assert.equal(y.counts.conflict, false);
      assert.equal(y.rows.some(row => row.endpoint?.kind === "implicit"), false);
      const bit = project(inspectGraphNet(graph, "y[2]"));
      assert.equal(bit.counts.drivers, input ? 0 : 1);
      assert.equal(bit.rows.some(row => row.endpoint?.kind === "implicit"), false);
    }
  });

  test(mode + " counts each original pin once, retaining distinct repeated mappings and port declarations", () => {
    const graph = graphOf(`module top(input [3:0] a,output [3:0] y);
      AND2_X1 u(.A1({a[3:2],a[3:2]}),.A2(a),.ZN(y)); endmodule`, mode);
    const raw = query(graph, "a"), view = project(raw);
    assert.equal(view.counts.drivers, 1);
    assert.equal(view.counts.loads, 2);
    assert.equal(view.rows.filter(row => row.rawPin === "A1").length, 2);
    const port = project(inspectGraphPortGroup(graph, "a", "input"));
    assert.equal(new Map(port.summary).get("Direction"), "input");
    assert.ok(port.rows.every(row => row.directionLabel === "Drives"));
    const output = project(inspectGraphPortGroup(graph, "y", "output"));
    assert.ok(output.rows.every(row => row.directionLabel === "Driven by"));
    const bitPeers = view.rows.flatMap(row => row.bitDetails || [row]).flatMap(row => row.peerTargets);
    assert.ok(bitPeers.some(peer => peer.portKind === "input"));
    assert.ok(bitPeers.every(peer => !peer.portKind || !peer.label.includes(".")));
    if (mode === "bits") {
      const bit = project(inspectGraphNet(graph, "a[2]")).rows.find(row => row.pin === "driver");
      assert.equal(bit.peerTargets[0].label, "a[2]");
    }
  });
}

test("ordinary wires omit placeholder drivers and keep a real cell whose pin matches its name", () => {
  const graph = graphOf("module top(output y); wire m; BUF A(.A(m),.Y(y)); endmodule", "bus");
  const raw = inspectGraphNet(graph, "m");
  assert.ok(raw.connections.some(row => row.endpoint.kind === "implicit"));
  const view = project(raw);
  assert.equal(view.counts.drivers, 0);
  assert.equal(view.counts.loads, 1);
  assert.deepEqual(view.rows.map(row => row.peers), ["A.A"]);
  const cell = graph.nodes.find(node => node.kind === "cell");
  const ports = project(inspectGraphNode(graph, cell));
  assert.equal(ports.rows.find(row => row.pin === "Y").peers, "y");
  assert.deepEqual(ports.rows.find(row => row.pin === "A").peerTargets, []);
  const conflict = graphOf("module t(input a,b,output y); BUF u(.A(a),.Y(y)); BUF v(.A(b),.Y(y)); endmodule", "bits");
  assert.equal(project(inspectGraphNet(conflict, "y")).counts.conflict, true);
});

test("display-only Join and hub terminals never enter logical counts", () => {
  const view = project({ kind: "net", summary: [], connections: [
    { pin: "driver", endpoint: { nodeId: "join", kind: "wiring" } },
    { pin: "load", endpoint: { nodeId: "hub", kind: "hub" } }
  ] });
  assert.equal(view.counts.drivers, 0);
  assert.equal(view.counts.loads, 0);
  assert.equal(view.counts.partial, true);
  assert.deepEqual(view.rows.map(row => row.directionLabel), ["Display source", "Display sink"]);
});

test("partial evidence preserves known counts and disambiguates occurrence paths without flattening them", () => {
  const connections = [["u/v"], ["u", "v"]].map(occurrencePath => ({
    pin: "load", direction: "input", endpoint: { kind: "cell", nodeId: "cell:x", rawPin: "a", occurrencePath }
  }));
  const partial = project({ kind: "net", summary: [], connections, partial: true });
  assert.equal(partial.counts.loads, 2);
  assert.equal(new Map(partial.summary).get("Loads"), "2 known");
  assert.equal(new Map(partial.summary).get("Coverage"), "partial");
  assert.equal(new Map(partial.summary).has("Driver conflict"), false);
});
