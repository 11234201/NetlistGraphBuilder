import assert from "node:assert/strict";
import test from "node:test";
import { inspectGraphNode } from "../../src/analysis/graphInspector.js";
import { projectConnectionInspection } from "../../src/domains/netlist/connection_inspection.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

function inspect(source, mode = "bus", name) {
  const { modules } = parseVerilog(source);
  const graph = buildWorkspaceGraph(modules[0], { moduleLibrary: modules, connectionMode: mode });
  const node = graph.nodes.find(item => item.kind === "cell" && (!name || item.ref.instance === name));
  const displayGraph = mode === "bus" ? projectNetlistBuses(graph) : graph;
  const raw = inspectGraphNode(graph, node);
  const before = structuredClone([raw.connections, raw.pinSignals, graph]);
  const result = projectConnectionInspection(raw, { displayGraph });
  assert.equal(result.connections, raw.connections);
  assert.deepEqual([raw.connections, raw.pinSignals, graph], before);
  return { raw, graph, ...result.presentation };
}

for (const mode of ["bus", "bits"]) {
  test(mode + " combines EQ signals and direct targets with the visible output alias", () => {
    const { pinGroups, raw } = inspect("module t(input [0:7] lhs,rhs,output same);assign same=lhs==rhs;endmodule", mode);
    assert.deepEqual(pinGroups.map(row => [row.rawPin, row.name, row.direction, row.width]), [
      ["A", "lhs[0:7]", "input", 8], ["B", "rhs[0:7]", "input", 8], ["Y", "same", "output", 1]
    ]);
    const [a, b, y] = pinGroups;
    assert.equal(a.netTarget.label, "lhs[0:7]");
    assert.equal(b.netTarget.label, "rhs[0:7]");
    assert.equal(y.netTarget.name, "same");
    assert.equal(y.peerTargets[0].label, "same");
    assert.notEqual(raw.connections.find(row => row.rawPin === "Y").net, "same");
    assert.equal(new Set(pinGroups.map(row => row.key)).size, 3);
    if (mode === "bits") {
      assert.deepEqual(a.netTarget.signalRange, { signalId: "lhs", left: 0, right: 7 });
      assert.equal(a.bitDetails.length, 8);
      assert.equal(a.bitDetails[7].peerTargets[0].label, "lhs[7]");
      assert.deepEqual(a.bitDetails.map(row => row.sequenceIndex), [0, 1, 2, 3, 4, 5, 6, 7]);
    }
  });

  test(mode + " keeps disjoint selections, repeated slots and real port identities", () => {
    const { pinGroups, rows } = inspect(`module t(input [7:0] a,output y);
      EQ u(.A({a[7:6],a[2:1]}),.B({a[7:6],a[7:6]}),.Y(y));endmodule`, mode);
    const [a, b] = pinGroups;
    assert.equal(a.netTarget, undefined);
    assert.deepEqual(a.netTargets.map(target => target.name), ["a[7:6]", "a[2:1]"]);
    assert.equal(b.netTarget.name, "a[7:6]");
    for (const group of [a, b]) {
      assert.deepEqual(group.bitDetails, rows.filter(row => row.rawPin === group.rawPin));
      assert.equal(new Set(group.bitDetails.map(bit => bit.sequenceIndex)).size, 4);
      assert.ok(group.peerTargets.every(target => target.portKind === "input"));
      if (mode === "bus") {
        assert.equal(group.peerTargets.length, 1);
        assert.match(group.peerTargets[0].id, /^bus-port:/);
        assert.equal(group.peerTargets[0].label, "a");
      }
    }
  });

  test(mode + " keeps both receiving pins on one cell, each with a separate target", () => {
    const { pinGroups } = inspect(`module t(input [3:0] a,output y);
      wire [3:0] n; BUF u(.A(a),.Y(n)); EQ v(.A(n),.B(n),.Y(y)); endmodule`, mode, "u");
    const y = pinGroups.find(row => row.rawPin === "Y");
    assert.deepEqual(y.peerTargets.map(peer => peer.terminalId).sort(), ["A", "B"]);
    assert.ok(y.peerTargets.every(target => target.id === "cell:v"));
    if (mode === "bits") {
      assert.equal(y.bitDetails.length, 4);
      assert.equal(y.bitDetails[0].peerTargets.length, 2);
      assert.notEqual(y.bitDetails[0].peerTargets[0].terminalId, y.peerTargets[0].terminalId);
    }
  });
}

test("one lane from a cell remains exact while several from its neighbor can share a pin", () => {
  const { pinGroups } = inspect(`module t(input [3:0] a,b,output y);wire [3:0] n,m;
    BUF u(.A(a),.Y(n)); BUF v(.A(b),.Y(m));
    EQ cmp(.A({n[3],m[2],m[1],m[0]}),.B(b),.Y(y)); endmodule`, "bits", "cmp");
  const [a] = pinGroups;
  assert.deepEqual(a.netTargets.map(target => target.name), ["n[3]", "m[2:0]"]);
  assert.deepEqual(a.peerTargets.map(target => target.terminalId), ["Y{3}", "Y"]);
  assert.equal(a.bitDetails[3].peerTargets[0].terminalId, "Y{0}");
});

test("folded outputs preserve the original wire and every visible alias", () => {
  const { pinGroups } = inspect(`module t(input [3:0] a,b,output y,z); wire n;
    EQ u(.A(a),.B(b),.Y(n)); assign y=n; assign z=n; endmodule`);
  const output = pinGroups.find(group => group.rawPin === "Y");
  assert.equal(output.name, "n");
  assert.deepEqual(output.netTargets.map(net => net.name), ["y", "z"]);
  assert.deepEqual(output.peerTargets.map(target => target.label).sort(), ["y", "z"]);
});

test("unresolved or unavailable signal facts never invent links or discard the exact table", () => {
  const { pinGroups, raw } = inspect(`module t(input [7:0] a, input [3:0] b,output y);
    CUSTOM_MACRO u(.A(a[31:24]),.B(b),.Y(y)); endmodule`);
  assert.equal(pinGroups[0].width, null);
  assert.equal(pinGroups[0].netTarget, undefined);
  assert.equal(pinGroups[0].name, "a[31:24]");
  for (const pinSignals of [undefined, raw.pinSignals.slice(1), [...raw.pinSignals, raw.pinSignals[0]]]) {
    const { presentation } = projectConnectionInspection({ ...raw, pinSignals });
    assert.equal(presentation.pinGroups, undefined);
    assert.equal(presentation.rows.length, raw.connections.length);
  }
  assert.equal(inspect("module t(input a,output y); BUF u(.A(a),.Y(y)); endmodule").pinGroups, undefined);
});

test("a failed peer lookup uses the original pin diagnostics boundary and preserves exact rows", () => {
  const { graph } = inspect(`module t(input [3:0] a, output [3:0] y); wire [3:0] n;
    BUF u(.A(a),.Y(n)); BUF v(.A(n),.Y(y)); endmodule`, "bits", "u");
  const source = graph.nodes.find(node => node.id === "cell:u");
  const error = new Error("Missing peer slots");
  const nodes = graph.nodes.map(node => node.id !== "cell:v" ? node : {
    ...node, get pinEndpoints() { throw error; }
  });
  const errors = [];
  const raw = inspectGraphNode({ ...graph, nodes }, source, { onPinSignalsFailure: issue => errors.push(issue) });
  assert.equal(errors.length, 1);
  assert.equal(errors[0], error);
  const { rows, pinGroups } = projectConnectionInspection(raw).presentation;
  assert.equal(pinGroups, undefined);
  assert.equal(rows.filter(row => row.rawPin === "Y").length, 4);
});

test("escaped ranges retain their display spelling and canonical targets independently", () => {
  const { pinGroups } = inspect(String.raw`module t(input [0:3] \a/0 ,output y);
    CUSTOM_MACRO u(.\I/p (\a/0 ),.Y(y)); endmodule`, "bits");
  assert.equal(pinGroups[0].rawPin, "I/p");
  assert.equal(pinGroups[0].netTarget.label, "\\a/0 [0:3]");
  assert.equal(pinGroups[0].netTarget.name, "a/0[0:3]");
});

test("a scoped Provider receives no aggregate ids outside the original target list", () => {
  const { raw } = inspect("module t(input [3:0] a,output [3:0] y); BUF u(.A(a),.Y(y)); endmodule", "bits");
  const scope = target => ({ ...target, moduleName: "child", rootModuleName: "top", occurrencePath: ["c"] });
  const connections = raw.connections.map(row => ({ ...row, netTarget: scope(row.netTarget), peerTargets: row.peerTargets.map(scope) }));
  const { pinGroups } = projectConnectionInspection({ ...raw, connections }).presentation;
  assert.equal(pinGroups[0].netTarget, undefined);
  assert.deepEqual(pinGroups[0].netTargets.map(target => target.name), ["a[3]", "a[2]", "a[1]", "a[0]"]);
  for (const target of pinGroups[0].peerTargets) assert.deepEqual(target.occurrencePath, ["c"]);
});
