import assert from "node:assert/strict";
import test from "node:test";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { parseTimingLog } from "../../src/timing/timingParser.js";

const source = String.raw`module isolated(input [0:0] q, input \q[0] , output y, z);
  BUF uv (.A(q[0]), .Y(y));
  BUF us (.A(\q[0] ), .Y(z));
endmodule`;

for (const kind of ["port", undefined]) {
  test(`timing preserves an escaped scalar port beside a vector bit (${kind || "inferred kind"})`, () => {
    const module = parseVerilog(source).modules[0];
    const original = structuredClone(module);
    for (const prefix of ["", "isolated/"]) {
      const timing = parseTimingLog(JSON.stringify({ module: "isolated", points: {
        [`${prefix}q[0]`]: { kind, at: 1, rt: 3, slack: 2 },
        [`${prefix}\\q[0]`]: { kind, at: 4, rt: 3, slack: -1 }
      } }));
      const graph = buildWorkspaceGraph(module, { timing });
      const bit = graph.nodes.find(node => node.kind === "input" && node.ref.parentName === "q");
      const scalar = graph.nodes.find(node => node.kind === "input" && node !== bit);
      assert.equal(bit?.timing?.slack, 2, `${prefix}: vector bit retains its own timing`);
      assert.equal(scalar?.timing?.slack, -1, `${prefix}: escaped scalar receives its own timing`);
      assert.equal(graph.timingSummary.matchedRecordCount, 2);
      assert.deepEqual(module, original);
    }
  });
}

test("imported net timing resolves whole buses and declared slices without injected range metadata", () => {
  const module = parseVerilog(`module ranges(input [3:0] a, output [3:0] y);
    wire [3:0] n; BUF u (.A(a), .Y(n)); assign y=n;
  endmodule`).modules[0];
  for (const point of ["n", "n[3:0]", "ranges/n[3:0]", "y[3:0]"]) {
    const timing = parseTimingLog(`@module ranges\npoint slack kind\n${point} -0.5 net`);
    const before = JSON.stringify(timing);
    const graph = buildWorkspaceGraph(module, { timing });
    assert.equal(graph.timingSummary.matchedRecordCount, 1, point);
    assert.equal(graph.nodes.find(node => node.ref?.instance === "u").timing?.worstSlack, -0.5, point);
    assert.equal(graph.netTiming[point.replace(/^ranges\//, "")]?.slack, -0.5, "Inspector uses the local net name");
    assert.equal(JSON.stringify(timing), before);
  }
});

test("imported compact net timing refuses overlapping drivers through interval diagnostics", () => {
  const module = parseVerilog(`module ranges(input [8191:0] a,b,output [8191:0] y);
    BUF u (.A(a), .Y(y)); BUF v (.A(b), .Y(y));
  endmodule`).modules[0];
  const timing = parseTimingLog("@module ranges\npoint slack kind\ny[8191:0] -0.5 net");
  const graph = buildWorkspaceGraph(module, { timing });
  assert.equal(graph.timingSummary.matchedRecordCount, 0);
  assert.equal(graph.timingSummary.diagnostics.unresolvedPins.reasons["multiple-net-drivers"], 1);
  assert.ok(graph.nodes.filter(node => node.kind === "cell").every(node => !node.timing));
});

test("imported compact net timing distinguishes proven whole slots from a partial bit", () => {
  const module = parseVerilog(`module ranges(input [8191:0] a,output [8191:0] y);
    BUF u (.A(a), .Y(y));
  endmodule`).modules[0];
  const full = buildWorkspaceGraph(module, { timing: parseTimingLog("@module ranges\npoint slack kind\ny[8191:0] -0.5 net") });
  assert.equal(full.nodes.find(node => node.ref?.instance === "u").timing?.worstSlack, -0.5);
  const partial = buildWorkspaceGraph(module, { timing: parseTimingLog("@module ranges\npoint slack kind\ny[0] -0.5 net") });
  assert.equal(partial.nodes.find(node => node.ref?.instance === "u").timing, undefined);
  assert.equal(partial.timingSummary.diagnostics.unresolvedPins.reasons["partial-signal-range"], 1);
});

test("imported net ranges retain occurrence isolation", () => {
  const design = parseVerilog(`module child(input [3:0] a,output [3:0] y); BUF u (.A(a),.Y(y)); endmodule
    module top(input [3:0] a,output [3:0] y,z); child first(.a(a),.y(y)); child second(.a(a),.y(z)); endmodule`);
  const module = design.modules.find(item => item.name === "child");
  const timing = parseTimingLog("@module top\npoint slack kind\ntop/first/y[3:0] -0.1 net\ntop/second/y[3:0] -0.9 net");
  const ambiguous = buildWorkspaceGraph(module, { timing, moduleLibrary: design.modules });
  assert.equal(ambiguous.timingSummary.ambiguousOccurrenceCount, 2);
  assert.ok(ambiguous.nodes.filter(node => node.kind === "cell").every(node => !node.timing));
  const selected = buildWorkspaceGraph(module, { timing, moduleLibrary: design.modules,
    occurrenceRootModuleName: "top", occurrencePath: ["first"] });
  assert.equal(selected.nodes.find(node => node.ref?.instance === "u").timing?.worstSlack, -0.1);
  assert.equal(selected.timingSummary.matchedRecordCount, 1);
});

test("imported escaped scalar net identity wins over a normalized vector range", () => {
  const module = parseVerilog(String.raw`module isolated(input a,b,output [0:0] q,output z);
    wire \q[0] ;
    BUF uv (.A(a),.Y(q[0])); BUF us (.A(b),.Y(\q[0] )); BUF load (.A(\q[0] ),.Y(z));
  endmodule`).modules[0];
  const timing = parseTimingLog(JSON.stringify({ module: "isolated", points: {
    "q[0]": { kind: "net", slack: -0.1 }, "\\q[0]": { kind: "net", slack: -0.9 }
  } }));
  const graph = buildWorkspaceGraph(module, { timing });
  assert.equal(graph.nodes.find(node => node.ref?.instance === "uv").timing?.worstSlack, -0.1);
  assert.equal(graph.nodes.find(node => node.ref?.instance === "us").timing?.worstSlack, -0.9);
});

test("whole-port and sliced port timing follow the same source ports in Bus and Bits", () => {
  const module = parseVerilog(`module ranges(input [4:7] a, output [7:4] y);
    BUF u (.A(a), .Y(y)); endmodule`).modules[0];
  const original = structuredClone(module);
  for (const connectionMode of ["bus", "bits"]) for (const [point, parent, bits] of [
    ["a", "a", [4, 5, 6, 7]], ["ranges/a[4:7]", "a", [4, 5, 6, 7]],
    ["y", "y", [4, 5, 6, 7]], ["ranges/y[6:5]", "y", [5, 6]]
  ]) {
    const timing = parseTimingLog(`@module ranges\npoint slack kind\n${point} -0.5 port`);
    const before = JSON.stringify(timing);
    const graph = buildWorkspaceGraph(module, { connectionMode, timing });
    const matched = graph.nodes.filter(node => node.timing);
    assert.equal(graph.timingSummary.matchedRecordCount, 1, `${connectionMode}: ${point}`);
    assert.equal(matched.length, connectionMode === "bus" ? 1 : bits.length);
    assert.ok(matched.every(node => (node.ref.parentName || node.ref.name) === parent));
    if (connectionMode === "bits") assert.deepEqual(matched.map(node => node.ref.bitIndex).sort(), bits);
    assert.equal(JSON.stringify(timing), before);
  }
  assert.deepEqual(module, original);
});

test("port slices reject ranges outside the declaration without annotating a partial overlap", () => {
  const module = parseVerilog("module ranges(input [4:7] a,output y); BUF u (.A(a[4]),.Y(y)); endmodule").modules[0];
  for (const connectionMode of ["bus", "bits"]) {
    const graph = buildWorkspaceGraph(module, { connectionMode,
      timing: parseTimingLog("@module ranges\npoint slack kind\na[5:8] -0.5 port") });
    assert.equal(graph.timingSummary.matchedRecordCount, 0);
    assert.ok(graph.nodes.every(node => !node.timing));
    assert.equal(graph.timingSummary.diagnostics.unmatchedExamples[0].point, "a[5:8]");
    assert.equal(graph.timingSummary.diagnostics.unmatchedExamples[0].line, 3);
  }
});

test("port range timing does not merge an escaped scalar with the selected vector", () => {
  const module = parseVerilog(String.raw`module isolated(input [1:0] q, input \q[1:0] , output [1:0] y, output z);
    BUF uv (.A(q),.Y(y)); BUF us (.A(\q[1:0] ),.Y(z)); endmodule`).modules[0];
  for (const connectionMode of ["bus", "bits"]) {
    const timing = parseTimingLog(JSON.stringify({ module: "isolated", points: {
      "q": { kind: "port", slack: -0.1 }, "\\q[1:0]": { kind: "port", slack: -0.9 }
    } }));
    const graph = buildWorkspaceGraph(module, { connectionMode, timing });
    const inputs = graph.nodes.filter(node => node.kind === "input");
    assert.equal(inputs.length, connectionMode === "bus" ? 2 : 3);
    for (const node of inputs) assert.equal(node.timing?.slack,
      (node.ref.parentName || node.ref.name) === "q" ? -0.1 : -0.9);
  }
});

test("bundled bus timing keeps the worst complete bit record instead of the first displayed bit", () => {
  const module = parseVerilog(`module ranges(input [3:0] a, output [3:0] y);
    assign y={a[2:0],a[3]}; endmodule`).modules[0];
  for (const records of ["a[0] 1 -0.1\na[3] 2 -0.9", "a[3] 2 -0.9\na[0] 1 -0.1", "a[3] 2 -0.9"]) {
    const full = buildWorkspaceGraph(module, { connectionMode: "bus",
      timing: parseTimingLog(`@module ranges\npoint at slack\n${records}`),
      timingDisplayPolicy: { metrics: ["at", "slack"], threshold: -0.5 } });
    const original = JSON.stringify(full);
    for (const graph of [full, { ...full, nodes: full.nodes.toReversed(), edges: full.edges.toReversed() }]) {
      const displayed = projectNetlistBuses(graph);
      const timing = displayed.nodes.find(node => node.kind === "input").timing;
      assert.equal(timing.slack, -0.9);
      assert.equal(timing.at, 2);
      assert.equal(timing.worstPin, "a[3]");
      assert.equal(timing.isCritical, true);
      assert.deepEqual(timing.badges.map(badge => [badge.metric, badge.value]), [["at", 2], ["slack", -0.9]]);
    }
    assert.equal(JSON.stringify(full), original);
  }
});
