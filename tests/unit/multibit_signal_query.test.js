import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { getSignalConnectionQuery, createSignalConnectionQuery } from "../../src/netlist/signal_connection_query.js";
import { inspectGraphNet } from "../../src/analysis/graphInspector.js";
import { netlistPathIndex, signalPathKey } from "../../src/domains/netlist/show_path.js";
import { annotateGraphTiming } from "../../src/timing/timingAnnotation.js";
import { parseTimingLog } from "../../src/timing/timingParser.js";

const graphFor = source => buildSchematicGraph(parseVerilog(source).modules[0]);
const concatSource = "module t(input [7:0] a,input [3:0] b,output [11:0] y); assign y={a,b}; endmodule";
const hugeSource = "module t(input [65535:0] a,output [65535:0] y); assign y=a; endmodule";
const range = (signalId, left, right = left) => ({ signalId, left, right });
const queryPath = (index, from, to) => index.query({ enabled: true, starts: [signalPathKey(from)], ends: [to] });

function repeatedGraph(count = 3, nested = false) {
  const reference = { kind: "reference", signalId: "a", rootName: "a", left: 3, right: 0, width: 4 };
  const item = nested ? { kind: "repeat", item: reference, count: 2, width: 8 } : reference;
  const rhs = { kind: "repeat", item, count, width: count * item.width };
  return { nodes: [{ id: "input:a", kind: "input", ref: { name: "a" } }], edges: [], signalConnections: {
    signalIds: { a: "a", y: "y" }, drivers: [{ id: "a", signalId: "a", left: 3, right: 0,
      source: { signalId: "a-pin", left: 0, right: 3 },
      endpoint: { nodeId: "input:a", pin: "a", rawPin: "a", kind: "input" } }], loads: [], aliases: [],
    wiring: [{ id: "repeat", lhs: range("y", rhs.width - 1, 0), rhs }]
  } };
}

test("structured concatenation queries preserve exact source positions and source artifacts", () => {
  const graph = graphFor(concatSource), before = JSON.stringify(graph), query = getSignalConnectionQuery(graph);
  const result = query.queryDrivers(range("y", 3, 0));
  assert.equal(result.partial, false);
  assert.deepEqual(result.matches.map(match => match.endpoint.nodeId), ["input:b_3_", "input:b_2_", "input:b_1_", "input:b_0_"]);
  assert.ok(result.matches.every(match => match.proof.kind === "exact-slot" && match.projections.length === 1));
  assert.equal(result.stats.materializedBits, 0);
  assert.equal(JSON.stringify(graph), before);
  assert.equal(getSignalConnectionQuery(graph), query);
});

test("a tiny repeat selection resolves only the matching copy without expanding its count", () => {
  const graph = repeatedGraph(1_000_000_000), before = JSON.stringify(graph), query = getSignalConnectionQuery(graph);
  const exact = query.queryDrivers(range("y", 7, 4));
  assert.equal(exact.partial, false);
  assert.equal(exact.matches.length, 1);
  assert.deepEqual(exact.matches[0].requested, { left: 7, right: 4 });
  assert.deepEqual(exact.matches[0].source, { signalId: "a-pin", left: 0, right: 3 });
  const all = query.queryDrivers(range("y", 3_999_999_999, 0));
  assert.equal(all.partial, true);
  assert.equal(all.matches.length, 1);
  assert.deepEqual(all.matches[0].proof.repeat, { count: 1_000_000_000, width: 4 });
  assert.ok(all.stats.steps < 20);
  assert.equal(all.stats.materializedBits, 0);
  assert.equal(JSON.stringify(graph), before);
});

test("nested repeats retain a compact load boundary for the original source", () => {
  const query = getSignalConnectionQuery(repeatedGraph(1_000_000_000, true));
  const result = query.queryLoads(range("a", 3, 0));
  assert.equal(result.partial, true);
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].proof.repeat.count, 1_000_000_000);
  assert.deepEqual(result.matches[0].proof.repeat.nested, [{ count: 2, width: 4 }]);
  assert.ok(result.stats.steps < 20);
});

test("cyclic compact wiring reports the branch and retains its independently proven driver", () => {
  const graph = repeatedGraph(1), wiring = graph.signalConnections.wiring[0];
  wiring.lhs = range("a", 3, 0);
  const result = getSignalConnectionQuery(graph).queryDrivers(range("a", 3, 0));
  assert.equal(result.partial, true);
  assert.ok(result.diagnostics.some(item => item.code === "interval.alias-cycle"));
  assert.deepEqual(result.matches.map(match => match.endpoint.nodeId), ["input:a"]);
  assert.equal(result.matches[0].proof.kind, "exact-slot");
});

test("Inspector reports range proof and the matching source terminals", () => {
  const graph = graphFor(concatSource);
  const result = inspectGraphNet(graph, "y", { signalRange: range("y", 3, 2) });
  assert.equal(result.partial, false);
  assert.deepEqual(result.connections.filter(row => row.pin === "driver").flatMap(row => row.peerTargets.map(peer => peer.id)),
    ["input:b_3_", "input:b_2_"]);
  assert.ok(result.connections.every(row => row.requestedRange && row.sourceRange && row.proof));
});

test("exact structured Show Path keys use existing wires and isolate unrelated concat lanes", () => {
  const graph = graphFor(concatSource), index = netlistPathIndex(graph);
  const low = queryPath(index, range("y", 3, 0), "output:y_0_");
  assert.equal(low.status, "complete");
  assert.ok(low.nodeIds.has("input:b_0_"));
  assert.equal([...low.nodeIds].some(id => id.startsWith("input:a")), false);
  assert.ok(low.edgeIds.size > 0);
  assert.equal(low.signalRangeProofs[0].partial, false);
  const other = queryPath(index, range("y", 3, 0), "output:y_11_");
  assert.equal(other.status, "no-path");
});

test("a compact partial slot remains a coverage boundary and cannot manufacture a bit path", () => {
  const graph = graphFor(hugeSource), index = netlistPathIndex(graph);
  const partial = queryPath(index, range("y", 3, 0), "output:y");
  assert.equal(partial.status, "partial");
  assert.deepEqual(partial.reasons, ["signal-range-boundary"]);
  assert.equal(partial.nodeIds.size, 0);
  assert.equal(partial.edgeIds.size, 0);
  assert.equal(partial.starts[0].reachabilityUnknown, true);
  assert.equal(partial.signalRangeProofs[0].matches[0].proof.reason, "partial-display-slot");
  const whole = queryPath(index, range("y", 65535, 0), "output:y");
  assert.equal(whole.status, "complete");
  assert.equal(whole.reasons.length, 0);
  assert.equal(index.query({ enabled: true, starts: ["input:a"], ends: ["output:y"] }).status, "complete");
  assert.equal(graph.nodes.length, 3);
});

test("interval cache replaces its query service when the pure connection artifact changes", () => {
  const graph = graphFor(concatSource), previous = getSignalConnectionQuery(graph);
  graph.signalConnections = { ...graph.signalConnections, drivers: [] };
  const next = getSignalConnectionQuery(graph);
  assert.notEqual(next, previous);
  assert.deepEqual(next.queryDrivers(range("y", 0)).matches, []);
  assert.ok(previous.queryDrivers(range("y", 0)).matches.length);
  assert.deepEqual(next.resolveRange("y"), range("y", 11, 0));
  graph.signalConnections.signalRanges = { ...graph.signalConnections.signalRanges, y: { msb: 2, lsb: 1, width: 2 } };
  const updated = getSignalConnectionQuery(graph);
  assert.notEqual(updated, next);
  assert.deepEqual(updated.resolveRange("y"), range("y", 2, 1));
});

test("invalid structured ranges return bounded diagnostics instead of throwing", () => {
  const query = getSignalConnectionQuery(repeatedGraph());
  for (const reference of [null, {}, range("y", Number.MAX_SAFE_INTEGER, -1), range("y", NaN)]) {
    const result = query.queryDrivers(reference);
    assert.equal(result.partial, true);
    assert.ok(result.diagnostics.length > 0);
    assert.deepEqual(result.matches, []);
  }
  const limited = createSignalConnectionQuery(repeatedGraph(), { maximumQuerySteps: 1 }).queryDrivers(range("y", 3, 0));
  assert.equal(limited.partial, true);
  assert.ok(limited.stats.steps <= 1);
});

test("structured Timing preserves metrics and uses only proven physical terminals", () => {
  const graph = graphFor(concatSource), timing = parseTimingLog("@module t\npoint slack kind\ny[0] -0.5 net");
  Object.assign(timing.records[0], { signalRange: range("y", 0), delay: 0.2, slew: 0.1, edge: "rise", slackDerived: true });
  const annotated = annotateGraphTiming(graph, timing, { querySignalDrivers: getSignalConnectionQuery(graph).queryDrivers });
  assert.equal(annotated.netTiming["y[0]"].driverNodeId, "input:b_0_");
  assert.equal(annotated.netTiming["y[0]"].delay, 0.2);
  assert.equal(annotated.netTiming["y[0]"].slew, 0.1);
  assert.equal(annotated.netTiming["y[0]"].edge, "rise");
  assert.equal(annotated.netTiming["y[0]"].slackDerived, true);
  assert.equal(annotated.nodes.find(node => node.id === "input:b_0_").timing.slack, -0.5);
  assert.equal(annotated.nodes.find(node => node.id === "input:a_0_").timing, undefined);
  const huge = graphFor(hugeSource);
  const partial = annotateGraphTiming(huge, timing, { querySignalDrivers: getSignalConnectionQuery(huge).queryDrivers });
  assert.equal(partial.netTiming["y[0]"].partial, true);
  assert.equal(partial.netTiming["y[0]"].driverNodeId, null);
  assert.equal(partial.nodes.find(node => node.id === "input:a").timing, undefined);
  assert.equal(partial.timingSummary.diagnostics.unresolvedPins.reasons["partial-signal-range"], 1);
});

test("structured Timing refuses overlapping driver intervals", () => {
  const graph = graphFor("module t(input [3:0] a,b,output [3:0] y); OP_BUF h(.A(a),.Y(y)); OP_BUF l(.A(b),.Y(y)); endmodule");
  const timing = parseTimingLog("@module t\npoint slack kind\ny[0] -0.5 net");
  Object.assign(timing.records[0], { signalRange: range("y", 0) });
  const annotated = annotateGraphTiming(graph, timing, { querySignalDrivers: getSignalConnectionQuery(graph).queryDrivers });
  assert.equal(annotated.netTiming["y[0]"], undefined);
  assert.equal(annotated.timingSummary.diagnostics.unresolvedPins.reasons["multiple-net-drivers"], 1);
  assert.ok(annotated.nodes.filter(node => node.kind === "cell").every(node => !node.timing));
});
