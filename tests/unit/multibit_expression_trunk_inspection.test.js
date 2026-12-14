import assert from "node:assert/strict";
import test from "node:test";
import { createNetlistNetInspection } from "../../src/app/netlist_object_inspection.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { inspectGraphNet } from "../../src/analysis/graphInspector.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { createInspectionBoundary } from "../../src/app/inspection_failures.js";

test("a failed selection never leaves links to a previous object actionable", () => {
  const graph = {}, reports = [], details = { textContent: "Previous object" };
  const inspect = createInspectionBoundary({ readGraph: () => graph, readDetails: () => details,
    report: entry => reports.push(entry) });
  const error = new Error("invalid slot");
  const fail = () => inspect("left", "cell", "u1", () => { throw error; });
  fail();
  fail();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].error, error);
  assert.equal(reports[0].operation, "netlist.inspector.selection");
  assert.match(details.textContent, /unavailable/);
  inspect("left", "cell", "u1", () => { details.textContent = "Recovered"; });
  fail();
  assert.equal(reports.length, 2);
});

function fixture(assignment = "assign y={a+b,4'b0};") {
  const [module] = parseVerilog(`module top(input [3:0] a,b, output [7:0] y, output [3:0] other);
    ${assignment} assign other=a-b; endmodule`).modules;
  const full = buildWorkspaceGraph(module, { connectionMode: "bus", showAliases: false });
  const display = projectNetlistBuses(full);
  const trunk = display.edges.find(edge => edge.syntheticNet && edge.label === "y[7:0]");
  assert.ok(trunk);
  const details = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  const failures = [];
  const inspect = createNetlistNetInspection({
    readGraph: side => side === "right" ? full : null,
    readDisplayGraph: side => side === "right" ? display : null,
    readDetails: () => details, readOptions: () => ({}), onSelection() {},
    netRouting: { isEnabled() { assert.fail("A synthetic trunk is not a routable logical net"); } },
    logBusTrunkInspectionFailure: diagnostic => failures.push(diagnostic)
  });
  return { full, trunk, details, failures, inspect };
}

test("the projected Join net keeps its display endpoints and inspects the exact source expression", () => {
  const { trunk, details, failures, inspect } = fixture();
  assert.deepEqual(trunk.logicalSignalRange, { signalId: "y", left: 7, right: 0 });
  assert.equal(trunk.signalSpan, undefined, "the synthetic net must retain its selection identity");
  inspect(trunk.net, "right");
  assert.match(details.innerHTML, /data-selection-label[^>]*>y\[7:0\]<\/strong>/);
  assert.match(details.innerHTML, /<code>Join\.out<\/code>/);
  assert.match(details.innerHTML, /data-bus-mapping="join"/);
  assert.match(details.innerHTML, /data-selection-target-kind="node"[^>]*><code>y\.Y<\/code>/);
  assert.match(details.innerHTML, /a \+ b/);
  assert.doesNotMatch(details.innerHTML, /a - b/);
  assert.deepEqual(failures, []);
});

test("the projected Join net lists each expression driver as a navigable connection", () => {
  const { trunk, details, failures, inspect } = fixture("assign y[7:4]=a+b; assign y[3:0]=a*b;");
  inspect(trunk.net, "right");
  const [segment, connections] = details.innerHTML.split(" data-expression-drivers>");
  assert.match(segment, /Display sources<\/dt><dd><code>1/);
  assert.match(segment, /Display sinks<\/dt><dd><code>1/);
  assert.doesNotMatch(segment, /data-selection-target-id="cell:/);
  assert.match(segment, /Join\.out/);
  assert.ok(connections);
  assert.match(connections, /data-selection-target-kind="node"[^>]*><code>y\[7:4\][^<]*\.Y/);
  assert.match(connections, /data-selection-target-kind="node"[^>]*><code>y\[3:0\][^<]*\.Y/);
  assert.match(details.innerHTML, /Expression drivers<\/dt><dd><code>2<\/code><\/dd>/);
  assert.doesNotMatch(connections, /other\.Y/);
  assert.deepEqual(failures, []);
});

test("a failed logical range query keeps the existing Join mapping and logs the original exception once", () => {
  const { full, trunk, details, failures, inspect } = fixture();
  const error = new Error("Unavailable logical signal facts", { cause: new Error("Original range failure") });
  Object.defineProperty(full, "signalConnections", { get() { throw error; } });
  inspect(trunk.net, "right");
  inspect(trunk.net, "right");
  assert.match(details.innerHTML, /<code>Join\.out<\/code>/);
  assert.match(details.innerHTML, /data-bus-mapping="join"/);
  assert.doesNotMatch(details.innerHTML, /a \+ b/);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].error, error);
  assert.equal(failures[0].operation, "netlist.inspector.bus-trunk");
  assert.equal(failures[0].code, "netlist.bus-trunk-mapping-unavailable");
  assert.equal(failures[0].side, "right");
});

test("nested range failures keep separate display and logical rows and recover per net, side and graph", () => {
  const { full, trunk } = fixture("assign y[7:4]=a+b; assign y[3:0]=a*b;");
  const display = projectNetlistBuses(full);
  const log = createProcessLog(), failures = [], mappingFailures = [];
  const details = { innerHTML: "", querySelector: () => null };
  let graph = full, failure = new Error("Cannot compact slots", { cause: new Error("bad slot") });
  const inspect = createNetlistNetInspection({
    readGraph: () => graph, readDisplayGraph: () => display, readDetails: () => details,
    readOptions: () => ({}), onSelection() {},
    logBusTrunkInspectionFailure: entry => mappingFailures.push(entry),
    logConnectionSummaryFailure(entry) {
      failures.push(entry);
      log.append({ level: "warning", phase: "navigation", message: "Signal summary unavailable", details: entry });
      throw new Error("sink failure");
    },
    inspectNet(source, name, options) {
      if (failure) options.onSummaryFailure(failure);
      return inspectGraphNet(source, name, { ...options, summarizeConnections: !failure });
    }
  });
  for (const net of [trunk.net, trunk.net, "a[3:0]", "a[3:0]", "b[3:0]"]) inspect(net, "right");
  assert.deepEqual(failures.map(item => item.netName), [trunk.net, "a[3:0]", "b[3:0]"]);
  assert.equal(failures[0].error, failure);
  const exported = JSON.parse(log.toJsonLines().split("\n")[0]).details;
  assert.equal(exported.operation, "netlist.inspector.connection-summary");
  assert.equal(exported.error.cause.message, "bad slot");
  assert.match(exported.error.stack, /Cannot compact slots/);
  assert.equal(exported.side, "right");
  assert.deepEqual(exported.signalRange, trunk.logicalSignalRange);
  inspect(trunk.net, "left");
  assert.match(details.innerHTML, /data-expression-drivers/);
  assert.match(details.innerHTML, /Join\.out/);
  failure = null;
  inspect(trunk.net, "right");
  failure = Object.assign(new Error("cancel"), { name: "AbortError" });
  inspect(trunk.net, "right");
  assert.equal(failures.length, 4);
  failure = new Error("again");
  inspect(trunk.net, "right");
  graph = { ...full };
  inspect(trunk.net, "right");
  assert.equal(failures.length, 6);
  assert.deepEqual(mappingFailures, []);
});
