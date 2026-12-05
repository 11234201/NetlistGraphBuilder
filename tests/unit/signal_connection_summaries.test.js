import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { inspectGraphNet } from "../../src/analysis/graphInspector.js";
import { resolveGraphSignalRange } from "../../src/domains/netlist/graph_object_refs.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const shiftCompare = await readFile(new URL("../fixtures/multibit/03_shift_compare.v", import.meta.url), "utf8");
const makeGraph = (text, connectionMode) => {
  const { modules } = parseVerilog(text);
  return buildWorkspaceGraph(modules[0], { connectionMode, moduleLibrary: modules });
};
const inspect = (graph, signalId, left, right = left, summarizeConnections = true) =>
  inspectGraphNet(graph, null, { signalRange: { signalId, left, right }, summarizeConnections });

test("the shift and compare fixture groups exact ranges with distinct expression IDs and original bit links", () => {
  for (const mode of ["bus", "bits"]) {
    const graph = makeGraph(shiftCompare, mode);
    const inspection = inspect(graph, "a", 15, 0);
    const { connectionSummaries, ...unchanged } = inspection;
    assert.deepEqual(unchanged, inspect(graph, "a", 15, 0, false));
    assert.equal(unchanged.connections.length, 23);
    assert.equal(connectionSummaries.length, 8);
    const [driver, ...loads] = connectionSummaries;
    assert.deepEqual([driver.pin, driver.peers], ["driver", "a[15:0]"]);
    assert.ok(loads.every(row => row.pin === "load"));
    const [and, xor] = ["&", "^"].map(symbol => loads.find(row => row.peers === `y_logic[15:0] (${symbol}).A[15:0]`));
    assert.notEqual(and.peerTargets[0].id, xor.peerTargets[0].id);
    const bits = Array.from({ length: 16 }, (_, index) => 15 - index);
    for (const row of connectionSummaries) {
      assert.deepEqual(row.bitDetails.map(detail => detail.netTarget.name), bits.map(bit => `a[${bit}]`));
    }
    assert.deepEqual(and.bitDetails.map(detail => detail.peerTargets[0].label), bits.map(bit => `y_logic[15:0].A{${bit}}`));
    assert.deepEqual(driver.bitDetails.map(detail => detail.peerTargets[0].id), bits.map(bit => `input:a_${bit}_`));
    const bit = inspect(graph, "a", 5);
    assert.equal(bit.connectionSummaries, undefined);
    assert.equal(bit.connections.length, 8);
  }
});

test("range summaries preserve requested order and resolved pin indices", () => {
  const graph = makeGraph(`module top(input [0:3] a, output [3:0] y);
    child u(.A({a[3],a[2],a[1],a[0]}), .Y(y)); endmodule
    module child(input [12:9] A, output [3:0] Y); assign Y=A; endmodule`);
  const [driver, load] = inspect(graph, "a", 0, 3).connectionSummaries;
  assert.equal(driver.peers, "a[0:3]");
  assert.equal(load.peers, "u.A[9:12]");
  assert.deepEqual(load.bitDetails.map(detail => detail.peerTargets[0].label), ["u.A{0}", "u.A{1}", "u.A{2}", "u.A{3}"]);
});

test("bare net selections keep the order of resolved ascending signal declarations", () => {
  const graph = makeGraph(`module t #(parameter BASE=4)(input [BASE:BASE+3] a, output [3:0] y);
    wire [10:13] w;
    assign w = a;
    assign y = ~w;
  endmodule`, "bits");
  for (const [signalId, left, right, driver] of [["a", 4, 7, "a[4:7]"], ["w", 10, 13, "a[4:7]"]]) {
    const range = resolveGraphSignalRange(graph, signalId);
    assert.deepEqual(range, { signalId, left, right });
    const inspection = inspectGraphNet(graph, signalId, { signalRange: range, summarizeConnections: true });
    assert.equal(inspection.summary.find(([key]) => key === "Name")[1], `${signalId}[${left}:${right}]`);
    const [source] = inspection.connectionSummaries;
    assert.equal(source.peers, driver);
    assert.deepEqual(source.bitDetails.map(detail => detail.netTarget.name),
      Array.from({ length: 4 }, (_, index) => `${signalId}[${left + index}]`));
  }
  assert.deepEqual(resolveGraphSignalRange(graph, "w[13:11]"), { signalId: "w", left: 13, right: 11 });
});

test("gaps, overlapping and repeated operands keep their exact rows", () => {
  for (const argument of ["{a[7:6],a[2:1]}", "{a[7:5],a[6:4]}", "{a[7:6],a[7:6]}", "{2{a[7:4]}}"]) {
    const graph = makeGraph(`module t(input [7:0] a, output [7:0] y); BUF u(.A(${argument}),.Y(y)); endmodule`);
    const result = inspect(graph, "a", 7, 0);
    assert.deepEqual((result.connectionSummaries || result.connections).filter(row => row.pin === "load"),
      result.connections.filter(row => row.pin === "load"), argument);
  }
});

test("undriven bits and multiple drivers keep the detailed connection evidence", () => {
  for (const body of ["assign y[3:1]=a[3:1];", "assign y[3:1]=a[3:1]; assign y[2:0]=b[2:0];"]) {
    const graph = makeGraph(`module t(input [3:0] a,b, output [3:0] y); ${body} endmodule`);
    const result = inspect(graph, "y", 3, 0);
    assert.ok(result.signalConnections.drivers.segments.some(segment => segment.driverCount !== 1));
    assert.equal(result.connectionSummaries, undefined);
  }
});
