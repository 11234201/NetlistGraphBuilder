import test from "node:test";
import assert from "node:assert/strict";
import { inspectGraphNet } from "../../src/analysis/graphInspector.js";
import { createCellRecognitionReporter } from "../../src/app/cell_recognition_log.js";
import { createIntervalQueryReporter } from "../../src/app/attribute_inspection_log.js";
import { createNetlistNetInspection } from "../../src/app/netlist_object_inspection.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { projectConnectionInspection } from "../../src/domains/netlist/connection_inspection.js";
import { projectPartialOutputs } from "../../src/domains/netlist/partial_output_projection.js";
import { projectNetlistBuses, projectForeignTerminalJoins } from "../../src/domains/netlist/netlist_bus_projection.js";
import { buildWorkspaceGraph, applyWorkspaceGraphTransforms } from "../../src/domains/netlist/netlist_graph_projection.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { createSignalConnectionQuery, getSignalConnectionQuery } from "../../src/netlist/signal_connection_query.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { annotateGraphTiming } from "../../src/timing/timingAnnotation.js";
import { parseTimingLog } from "../../src/timing/timingParser.js";
import { splitDemand } from "../../tools/connection_budget_audit.mjs";

const budget = { stage: "collection", maximumRecords: 100000, acceptedRecords: 100000, demandAtLeast: 100001 };
const exhausted = { drivers: [], loads: [], aliases: [], wiring: [], conflicts: [], signalIds: {}, diagnostics: [], recordBudget: budget };
const build = source => buildSchematicGraph(parseVerilog(source).modules[0]);

test("name lookup preserves physical edges without certifying lost signals as undriven", () => {
  const full = build("module t(input [1:0] a, output [1:0] y, input s, output q); assign y=a; assign q=s; endmodule");
  const incomplete = { ...full, signalConnections: exhausted };
  const expected = inspectGraphNet(full, "y").connections;
  assert.ok(expected.length);
  const named = inspectGraphNet(incomplete, "y");
  assert.deepEqual(named.connections, expected);
  assert.equal(named.partial, true);
  assert.equal(Object.fromEntries(named.summary).Coverage, "partial");
  assert.equal(Object.fromEntries(named.summary)["Interval records"], "Collection limit reached");
  assert.equal(projectConnectionInspection(inspectGraphNet(incomplete, "y[1]")).presentation.counts.undriven, false);
  assert.equal(inspectGraphNet(incomplete, "s").partial, undefined);
  const timing = parseTimingLog("@module t\npoint slack kind\ny -0.5 net\nq -0.1 net");
  const query = getSignalConnectionQuery(incomplete);
  const annotated = annotateGraphTiming(incomplete, timing, { querySignalDrivers: query.queryDrivers,
    resolveSignalRange: query.resolveRange });
  assert.equal(annotated.netTiming.y.partial, true);
  assert.equal(annotated.netTiming.y.driverNodeId, null);
  assert.equal(annotated.netTiming.a, undefined);
  assert.equal(annotated.netTiming.q.driverNodeId, "input:s");
  assert.equal(annotated.nodes.find(node => node.id === "input:a").timing, undefined);
});

test("incomplete records preserve output contacts and prevent unique timing attribution with surviving matches", () => {
  const graph = build("module t(input [1:0] a, output [3:0] y); assign y={2{a}}; endmodule");
  const partial = { ...graph, partialOutputLoads: [{ signalId: "y", members: [] }], signalConnections: exhausted };
  assert.equal(projectPartialOutputs(partial), partial);
  const { drivers, loads, aliases, wiring } = graph.signalConnections;
  const query = createSignalConnectionQuery(graph, { maximumRecords: drivers.length + loads.length + aliases.length + wiring.length });
  const range = { signalId: "y", left: 3, right: 0 };
  assert.ok(query.queryDrivers(range).matches.length);
  const timing = parseTimingLog("@module t\npoint slack kind\ny -0.5 net");
  timing.records[0].signalRange = range;
  const annotated = annotateGraphTiming(graph, timing, { querySignalDrivers: query.queryDrivers, resolveSignalRange: query.resolveRange });
  assert.equal(annotated.netTiming.y.driverNodeId, null);
  assert.equal(annotated.netTiming.y.recordBudget.stage, "query");
  assert.equal(annotated.nodes.filter(node => node.kind === "input" && node.timing).length, 0);
});

test("a full warning sample preserves both the input conflict and the omitted interval count in JSONL", () => {
  const report = createCellRecognitionReporter(), log = createProcessLog();
  const write = (level, phase, message, details) => log.append({ level, phase, message, details });
  const graph = { moduleName: "w", signalConnections: exhausted, diagnostics: [
    ...Array.from({ length: 28 }, () => ({ code: "net-unresolved-driver" })),
    { code: "net-multiple-drivers", moduleInput: true }, { code: "interval.record-limit", recordBudget: budget }
  ] };
  for (const side of [null, "left", "right", "left"]) report(write, graph, { side, requestId: 7 });
  const rows = log.toJsonLines().trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.details.side), [null, "left", "right"]);
  for (const { details } of rows) {
    assert.equal(details.diagnostics.length, 20);
    assert.ok(details.diagnostics.some(x => x.moduleInput));
    assert.deepEqual(details.recordBudget, budget);
    assert.equal(details.truncated, true);
  }
});

test("selection warnings follow current scope, exclude stale results and isolate provider snapshots", () => {
  const rows = [], reportIntervals = createIntervalQueryReporter(row => rows.push(row));
  const graph = build("module t(input [1:0] a, output [1:0] y); assign y=a; endmodule");
  const inspection = { ...inspectGraphNet(graph, "y"), recordBudget: { ...budget, stage: "query" }, partial: true };
  let owner = graph, stale = false;
  const render = createNetlistNetInspection({ reportIntervals, readGraph: () => owner, readDisplayGraph: () => graph,
    readDetails: () => ({}), readOptions: () => ({}), onSelection() {},
    inspectNet() { if (stale) owner = {}; return inspection; } });
  for (const side of ["left", "left", "right"]) render("y", side);
  stale = true;
  render("y");
  assert.deepEqual(rows.map(row => row.side), ["left", "right"]);
  assert.equal(rows[0].operation, "netlist.signal-query");
  const context = { moduleName: "t", netName: "y", documentId: "d", documentRevision: 4 };
  reportIntervals(graph, null, { recordBudget: budget }, context);
  assert.equal(rows.length, 2);
  for (const revision of [4, 4, 5]) reportIntervals(graph, null, { recordBudget: budget },
    { ...context, documentRevision: revision, providerSnapshot: true });
  assert.deepEqual(rows.slice(2).map(row => row.documentRevision), [4, 5]);
  assert.doesNotThrow(() => createIntervalQueryReporter(() => { throw Error("sink"); })(graph, null, inspection, context));
});

test("direct wire evidence follows the current snapshot and does not activate a lazy provider", () => {
  const module = parseVerilog("module t(input [1:0] a, output [1:0] y); assign y=a; endmodule").modules[0];
  const graph = buildWorkspaceGraph(module, { connectionMode: "bits" });
  const name = graph.edges.find(edge => edge.signalSpan).net;
  assert.equal(inspectGraphNet(graph, name).partial, undefined);
  const replaced = { ...graph, signalConnections: exhausted };
  assert.deepEqual(inspectGraphNet(replaced, name).recordBudget, budget);
  const lazy = { ...graph, diagnostics: [{ code: "interval.record-limit", recordBudget: budget }],
    get signalConnections() { throw new Error("unrequested range"); } };
  assert.deepEqual(inspectGraphNet(lazy, name).recordBudget, budget);
  assert.equal(inspectGraphNet(graph, name).partial, undefined);
});

test("legacy display names without interval records cannot certify an undriven range", () => {
  const graph = build("module t(input [1:0] a, output [1:0] y); assign y=a; endmodule");
  const { signalIds, signalRanges } = graph.signalConnections;
  const legacy = { ...graph, partialOutputLoads: [{ signalId: "y", members: [] }], signalConnections: { signalIds, signalRanges } };
  assert.equal(projectPartialOutputs(legacy), legacy);
  assert.ok(inspectGraphNet(legacy, "y").connections.length);
  const selected = inspectGraphNet(legacy, "y", { signalRange: { signalId: "y", left: 1, right: 0 } });
  assert.ok(selected.diagnostics.some(warning => warning.code === "signal.records-unavailable"));
  const { counts } = projectConnectionInspection(selected).presentation;
  assert.equal(counts.partial, true);
  assert.equal(counts.undriven, false);
});

test("a partial query preserves an independently proven conflict only on intersecting bits", () => {
  const graph = build("module t(input [1:0] a,b,output [7:0] y); assign y[3:0]={2{a}}; assign y[3:0]={2{b}}; endmodule");
  const facts = graph.signalConnections;
  const limit = facts.drivers.length + facts.loads.length + facts.aliases.length + facts.wiring.length;
  const query = createSignalConnectionQuery(graph, { maximumRecords: limit });
  assert.equal(query.recordBudget.stage, "query");
  assert.equal(query.queryDrivers({ signalId: "y", left: 1, right: 0 }).segments[0].driverCount, 1);
  // Replay only the first surviving assignment, preserving collection facts.
  const partial = { ...graph, signalConnections: { ...facts, wiring: facts.wiring.slice(0, 1),
    diagnostics: [{ code: "signal.wiring-budget", partial: true }] } };
  for (const [left, right, conflict] of [[0, 1, true], [4, 3, true], [7, 4, false]]) {
    const selected = inspectGraphNet(partial, "y", { signalRange: { signalId: "y", left, right } });
    const { counts } = projectConnectionInspection(selected).presentation;
    assert.equal(counts.partial, true);
    assert.equal(counts.conflict, conflict);
  }
});

test("bounded JSONL retains interval evidence before long names and occurrence paths", () => {
  const log = createProcessLog();
  const write = (level, phase, message, details) => log.append({ level, phase, message, details });
  const name = "u".repeat(4096);
  const graph = { signalConnections: exhausted, diagnostics: [
    ...Array.from({ length: 25 }, () => ({ code: "net-unresolved-driver", net: name })),
    { code: "net-multiple-drivers", moduleInput: true }
  ] };
  createCellRecognitionReporter()(write, graph);
  createIntervalQueryReporter(details => write("warning", "navigation", "query", details))(graph, "left",
    { recordBudget: { ...budget, stage: "query" } }, { occurrencePath: Array(8).fill(name) });
  const [collected, queried] = log.toJsonLines().trim().split("\n").map(line => JSON.parse(line).details);
  assert.equal(collected.hasModuleInput, true);
  assert.equal(collected.truncated, true);
  assert.deepEqual(collected.recordBudget, budget);
  assert.equal(queried.operation, "netlist.signal-query");
  assert.equal(queried.code, "interval.record-limit");
  assert.equal(queried.partial, true);
  assert.equal(queried.recordBudget.stage, "query");
});

test("compact aliases, projection and label limits use separate counters", () => {
  const module = parseVerilog("module t; wire [4096:0] x,y; assign y=x; endmodule").modules[0];
  const graph = buildSchematicGraph(module, { connectionMode: "bits" });
  assert.equal(graph.connectionDetailBudget.compactAssignments, 1);
  assert.equal(graph.connectionDetailBudget.compactAssignLanes, 1);
  assert.equal(graph.connectionDetailBudget.unresolvedBoundaries, 0);
  const log = createProcessLog();
  createCellRecognitionReporter()((level, phase, message, details) => log.append({ level, phase, message, details }), graph);
  assert.equal(JSON.parse(log.toJsonLines()).details.bitBudget.compactAssignments, 1);
  for (const demand of [4095,4096,4097]) {
    const { detailBudget, omittedSplitAdapters } = splitDemand(demand);
    assert.equal(detailBudget.splitBits, demand <= 4096 ? demand : 0);
    assert.equal(detailBudget.maximumLabelBits, 4096);
    assert.equal(detailBudget.remainingBits + detailBudget.splitBits + detailBudget.overlapBits, 4096);
    assert.equal(omittedSplitAdapters, Number(demand > 4096));
  }
  const m = parseVerilog("module m(input a,b,c,output y);wire t; assign t=a; assign t=b; assign y=t&c; endmodule").modules[0];
  const full = buildWorkspaceGraph(m, { connectionMode: "bus" });
  const visible = projectNetlistBuses(applyWorkspaceGraphTransforms(full), full);
  const annotated = { ...visible, busProjection: { ...visible.busProjection, detailBudget: { remainingBits: 16 } } };
  const joined = projectForeignTerminalJoins(annotated, full);
  assert.notEqual(joined, annotated);
  assert.deepEqual(joined.busProjection.detailBudget, annotated.busProjection.detailBudget);
});
