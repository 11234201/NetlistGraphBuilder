import test from "node:test";
import assert from "node:assert/strict";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { queryNetlistView } from "../../src/domains/netlist/netlist_view_query.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { resolveBusSignalIdentity } from "../../src/domains/netlist/bus_signal_identity.js";
import { createNetlistAdapterInspection, createNetlistNetInspection } from "../../src/app/netlist_object_inspection.js";
import { renderObjectDetails } from "../../src/ui/objectDetailsPanel.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { inspectGraphNet } from "../../src/analysis/graphInspector.js";

test("copying a logical slice preserves the Verilog escape and the boundary before the selector", () => {
  const [module] = parseVerilog(String.raw`module t(input [7:0] \esc/path[0] , output [3:0] y);
    assign y=\esc/path[0] [3:0]; endmodule`).modules;
  const full = buildWorkspaceGraph(module, { connectionMode: "bus", showAliases: false });
  const signalId = full.signalConnections.signalIds["esc/path[0]"];
  const signalRange = { signalId, left: 3, right: 0 };
  const model = inspectGraphNet(full, signalId, { signalRange });
  assert.ok(renderObjectDetails(model, { canonicalName: signalId }).includes(
    String.raw`data-inspector-copy="\esc/path[0] [3:0]"`));
});

function fixture(statements) {
  const [module] = parseVerilog(`module t(input [3:0] a,b,output [7:0] y); ${statements} endmodule`).modules;
  const full = buildWorkspaceGraph(module, { connectionMode: "bus", showAliases: false });
  const display = projectNetlistBuses(queryNetlistView(full, { mode: "whole" }).visibleGraph, full);
  const join = display.nodes.find(node => node.gateKind === "join");
  assert.ok(join);
  const trunk = display.edges.find(e => e.busAdapterNodeId === join.id);
  const details = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  const notices = [], log = createProcessLog();
  const settings = { readGraph: () => full, readDisplayGraph: () => display, readDetails: () => details,
    readOptions: () => ({}), onSelection() {},
    logBusTrunkInspectionFailure(entry) {
      notices.push(entry);
      log.append({ level: "warning", phase: "navigation", message: "Failed to read selected range", details: entry });
      throw new Error("failed sink");
    } };
  const inspectNet = createNetlistNetInspection(settings);
  const inspectNode = createNetlistAdapterInspection(settings);
  return { full, display, trunk, notices, log,
    header() { inspectNet(trunk.net); return details.innerHTML; },
    body(side) { return inspectNode(join, side); }
  };
}

test("source ranges survive non-overlapping drivers, holes and conflicts on the same terminal", () => {
  const example = fixture("assign y[7:4]=a+b; assign y[5:2]=a-b;");
  assert.deepEqual(example.trunk.logicalSignalRange, { signalId: "y", left: 7, right: 0 });
  for (const html of [example.header(), renderObjectDetails(example.body())]) {
    assert.match(html, /data-inspector-copy="y\[7:0\]"/);
    assert.match(html, /Driver conflict<\/dt><dd><code>\[5:4\]/);
    assert.match(html, /Undriven<\/dt><dd><code>\[1:0\]/);
    assert.match(html, /data-signal-sources/);
    assert.match(html, /a \+ b/);
    assert.match(html, /a - b/);
  }
  assert.doesNotMatch(fixture("assign y[7:4]=a+b; assign y[3:0]=a-b;").header(), /Driver conflict|Undriven/);
  assert.deepEqual(example.notices, []);
});

test("a single operator describes only its own interval beside constants or zero extension", () => {
  for (const [statement, range, other] of [["assign y={a+b,4'b0};", "y[7:4]", "Constant"],
    ["assign y=(a==b);", "y[0]", "Fill"]]) {
    const example = fixture(statement);
    const model = example.body();
    assert.deepEqual(model.definitionRows[0], ["Applies to", range]);
    assert.ok(model.coverageRows.some(([key]) => key === other));
    assert.deepEqual(example.notices, []);
  }
});

test("failed adapter lookups keep mappings, isolate sides, recover and preserve the original error in JSONL", () => {
  const example = fixture("assign y={a+b,4'b0};");
  const original = example.full.signalConnections;
  const error = new Error("range lookup failed", { cause: new Error("missing index") });
  let fail = true;
  Object.defineProperty(example.full, "signalConnections", { get() { if (fail) throw error; return original; } });
  for (const side of ["left", "left", "right"]) {
    const model = example.body(side);
    assert.ok(model.busMapping.rows.length);
    assert.equal(model.busIdentity.copyName, "y[7:0]");
    assert.equal(model.definitionPresentation, undefined);
  }
  assert.equal(example.notices.length, 2);
  assert.equal(example.notices[0].error, error);
  const { details } = JSON.parse(example.log.toJsonLines().split("\n")[0]);
  assert.equal(details.code, "netlist.bus-trunk-mapping-unavailable");
  assert.equal(details.side, "left");
  assert.equal(details.error.cause.message, "missing index");
  assert.match(details.error.stack, /range lookup failed/);
  fail = false;
  assert.equal(example.body("left").busIdentity.copyName, "y[7:0]");
  fail = true;
  example.body("left");
  assert.equal(example.notices.length, 3);
});

test("repeated sources retain distinct positions and changing the edge array invalidates the selection index", () => {
  const { trunk, display } = fixture("assign y={a,a};");
  const before = structuredClone(display);
  const read = () => resolveBusSignalIdentity(display, trunk).segments;
  const rows = read();
  assert.deepEqual(rows.map(({ position, width }) => [position, width]), [[0, 4], [4, 4]]);
  assert.deepEqual(display, before);
  display.edges = display.edges.toReversed();
  assert.deepEqual(read(), rows);
  display.edges = display.edges.filter(e => e.target !== trunk.source || e.targetSequencePosition !== 0);
  assert.deepEqual(read().map(r => r.position), [4]);
});
