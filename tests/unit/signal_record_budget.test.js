import assert from "node:assert/strict";
import test from "node:test";
import { inspectGraphNet } from "../../src/analysis/graphInspector.js";
import { netlistPathIndex, signalPathKey } from "../../src/domains/netlist/show_path.js";
import { collectionRecordBudget } from "../../src/netlist/connection_record_budget.js";
import { createModuleConnectionResolver } from "../../src/netlist/connection_resolver.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { createGraphSignalConnections } from "../../src/netlist/graph_signal_connections.js";
import { createSignalConnectionQuery, getSignalConnectionQuery } from "../../src/netlist/signal_connection_query.js";
import { SIGNAL_INTERVAL_POLICY } from "../../src/netlist/signal_interval_index.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { annotateGraphTiming } from "../../src/timing/timingAnnotation.js";
import { parseTimingLog } from "../../src/timing/timingParser.js";

const graphFor = text => buildSchematicGraph(parseVerilog(text).modules[0]);
const range = { signalId: "y", left: 1, right: 0 };
const whole = "module t(input [1:0] a, output [1:0] y); assign y=a; endmodule";
const repeated = "module t(input [1:0] a, output [3:0] y); assign y={2{a}}; endmodule";
const limit = { stage: "collection", maximumRecords: 100000, acceptedRecords: 100000, demandAtLeast: 100001 };

test("the first rejected record invalidates the batch and survives saturated diagnostics and transport", () => {
  const module = parseVerilog("module t(output [1:0] y); endmodule").modules[0];
  const resolver = createModuleConnectionResolver(module);
  const collector = createGraphSignalConnections(module, {
    getSignalId: resolver.getSignalId, getPortSequence: resolver.getPortSequence,
    getAssignSequence: () => ({ issue: "unresolved-assign-width" })
  });
  const port = module.ports[0];
  for (let i = 0; i < SIGNAL_INTERVAL_POLICY.maximumDiagnostics; i++) collector.addAssign({}, "invalid" + i);
  for (let i = 0; i < 100003; i++) collector.addPort(port, port, { id: "output:" + i, kind: "output" });
  const facts = structuredClone(collector.finish());
  assert.deepEqual(facts.recordBudget, limit);
  assert.equal(facts.diagnosticsTruncated, true);
  assert.equal(facts.diagnostics.length, SIGNAL_INTERVAL_POLICY.maximumDiagnostics);
  const warning = facts.diagnostics.at(-1);
  assert.equal(warning.code, "interval.record-limit");
  assert.equal(warning.operation, "netlist.connections.collect");
  assert.equal(warning.moduleName, "t");
  assert.deepEqual(warning.recordBudget, limit);
  for (const key of ["drivers", "loads", "aliases", "wiring", "conflicts"]) assert.deepEqual(facts[key], []);
  assert.deepEqual(facts.signalIds, {});
  const query = createSignalConnectionQuery({ signalConnections: facts }, { maximumDiagnostics: 1 });
  assert.equal(query.resolveRange("y"), null);
  assert.equal(query.resolveRange("y[1]"), null);
  assert.deepEqual(query.recordBudget, limit);
  const result = query.query(range);
  assert.deepEqual(result.recordBudget, limit);
  for (const side of [result.drivers, result.loads]) {
    assert.equal(side.partial, true);
    assert.equal(side.diagnosticsTruncated, true);
    assert.deepEqual(side.diagnostics, [warning]);
    assert.deepEqual(side.recordBudget, limit);
  }
});

test("a repeat's pseudo-load crosses the query budget after successful collection", () => {
  const graph = graphFor(repeated), before = structuredClone(graph);
  const { drivers, loads, aliases, wiring } = graph.signalConnections;
  assert.equal(wiring.length, 1);
  const maximumRecords = drivers.length + loads.length + aliases.length + wiring.length;
  assert.equal(collectionRecordBudget(graph.signalConnections), null);
  const fit = createSignalConnectionQuery(graph, { maximumRecords: maximumRecords + 1 });
  assert.equal(fit.recordBudget, undefined);
  assert.equal(fit.queryDrivers(range).partial, false);
  const over = createSignalConnectionQuery(graph, { maximumRecords });
  const expected = { stage: "query", maximumRecords, acceptedRecords: maximumRecords, demandAtLeast: maximumRecords + 1 };
  assert.deepEqual(over.recordBudget, expected);
  assert.deepEqual(over.resolveRange("y"), { ...range, left: 3 });
  assert.deepEqual(over.resolveRange("y[1]"), { ...range, right: 1 });
  for (const result of [over.queryDrivers(range), over.queryLoads(range), over.queryDrivers(over.resolveRange("y[1]"))]) {
    assert.equal(result.partial, true);
    assert.deepEqual(result.recordBudget, expected);
    const warning = result.diagnostics.find(item => item.code === "interval.record-limit");
    assert.equal(warning.operation, "netlist.signal-query");
    assert.deepEqual(warning.recordBudget, expected);
  }
  const step = createSignalConnectionQuery(graph, { maximumQuerySteps: 1 }).queryDrivers(range);
  assert.equal(step.recordBudget, undefined);
  assert.ok(step.diagnostics.some(item => item.code === "signal.wiring-budget"));
  assert.ok(!step.diagnostics.some(item => item.code === "interval.record-limit"));
  assert.deepEqual(graph, before);
});

test("direct over-budget input fails atomically and is independent of terminal order", () => {
  const graph = graphFor(whole);
  const probe = () => createSignalConnectionQuery(graph, { maximumRecords: 2 }).queryDrivers(range);
  const result = probe();
  assert.deepEqual(result.recordBudget, { stage: "query", maximumRecords: 2, acceptedRecords: 0, demandAtLeast: 3 });
  assert.equal(result.partial, true);
  assert.deepEqual(result.matches, []);
  assert.equal(result.diagnostics.filter(item => item.code === "interval.record-limit").length, 1);
  graph.nodes.reverse();
  graph.edges.reverse();
  assert.deepEqual(probe(), result);
  assert.equal(createSignalConnectionQuery(graph, { maximumRecords: 3 }).queryDrivers(range).partial, false);
});

test("empty, legacy incomplete and restored connection sets remain distinct across cache changes", () => {
  const graph = graphFor("module t(output [1:0] y); endmodule");
  const query = getSignalConnectionQuery(graph);
  assert.equal(query.recordBudget, undefined);
  const empty = query.queryDrivers(range);
  assert.equal(empty.partial, false);
  assert.equal(empty.segments[0].driverCount, 0);
  graph.signalConnections.diagnostics.push({ code: "interval.record-limit", partial: true });
  const previous = getSignalConnectionQuery(graph);
  assert.notEqual(previous, query);
  assert.deepEqual(previous.recordBudget, { stage: "collection" });
  assert.equal(previous.queryDrivers(range).partial, true);
  graph.signalConnections.diagnostics = [];
  graph.signalConnections.recordBudget = { ...limit };
  const transported = getSignalConnectionQuery(graph);
  assert.deepEqual(transported.recordBudget, limit);
  delete graph.signalConnections.recordBudget;
  assert.deepEqual(getSignalConnectionQuery(graph).queryDrivers(range), empty);
  assert.deepEqual(transported.queryDrivers(range).recordBudget, limit);
});

test("ordinary wires survive missing evidence without proving an undriven range, path or Timing source", () => {
  const graph = graphFor(whole);
  graph.signalConnections = { drivers: [], loads: [], aliases: [], wiring: [], conflicts: [],
    signalIds: {}, diagnostics: [], recordBudget: { ...limit } };
  assert.ok(graph.edges.length);
  const inspection = inspectGraphNet(graph, "y", { signalRange: range });
  assert.equal(inspection.partial, true);
  assert.deepEqual(inspection.signalConnections.recordBudget, limit);
  const path = netlistPathIndex(graph).query({ enabled: true, starts: [signalPathKey(range)], ends: ["output:y"] });
  assert.equal(path.status, "partial");
  assert.deepEqual(path.signalRangeProofs[0].recordBudget, limit);
  const timing = parseTimingLog("@module t\npoint slack kind\ny[1:0] -0.5 net");
  timing.records[0].signalRange = range;
  const annotated = annotateGraphTiming(graph, timing, { querySignalDrivers: getSignalConnectionQuery(graph).queryDrivers });
  assert.equal(annotated.netTiming["y[1:0]"].partial, true);
  assert.equal(annotated.netTiming["y[1:0]"].driverNodeId, null);
  assert.equal(annotated.nodes.find(node => node.id === "input:a").timing, undefined);
});
