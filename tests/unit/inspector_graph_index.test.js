import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inspectGraphNet } from "../../src/analysis/graphInspector.js";
import { graphNodeIndex, graphNetEdges, firstSignalSpan, incidentEdges } from "../../src/analysis/inspector_graph_index.js";
import { createNetlistNetInspection } from "../../src/app/netlist_object_inspection.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { inspectNetlistBusAdapter } from "../../src/domains/netlist/netlist_bus_adapter_inspection.js";
import { queryNetlistView } from "../../src/domains/netlist/netlist_view_query.js";

const text = readFileSync(new URL("../fixtures/multibit/identity_a.v", import.meta.url), "utf8");
const full = buildWorkspaceGraph(parseVerilog(text).modules[0], { connectionMode: "bus", showAliases: false });
const display = projectNetlistBuses(queryNetlistView(full, { mode: "whole" }).visibleGraph, full);

function counted(data) {
  let visits = 0;
  const watch = rows => new Proxy(rows, { get(target, prop, receiver) {
    if (typeof prop === "string" && /^\d+$/.test(prop)) visits++;
    return Reflect.get(target, prop, receiver);
  } });
  return { graph: { ...data, nodes: watch(data.nodes), edges: watch(data.edges) }, visits: () => visits };
}

test("repeated selections of logical ranges, trunks and adapter bodies reuse graph indexes", () => {
  const original = structuredClone(display);
  const logical = counted(full), shown = counted(display);
  const adapters = display.nodes.filter(node => node.busAdapter);
  const trunks = display.edges.filter(edge => edge.syntheticNet);
  assert.equal(adapters.length, 2);
  assert.equal(trunks.length, 2);
  const select = () => [
    inspectGraphNet(logical.graph, "y[7:4]", { signalRange: { signalId: "y", left: 7, right: 4 } }),
    ...adapters.map(node => inspectNetlistBusAdapter(shown.graph, node)),
    ...trunks.map(edge => inspectGraphNet(shown.graph, edge.net))
  ];
  const before = select(), visits = [logical.visits(), shown.visits()];
  assert.ok(visits.every(n => n > 0));
  assert.deepEqual(select(), before);
  assert.deepEqual([logical.visits(), shown.visits()], visits);
  assert.deepEqual(display, original);
});

test("the complete Inspector selection path performs no full array walks after warmup", () => {
  const logical = counted(full), shown = counted(display);
  const details = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  const select = createNetlistNetInspection({ readGraph: () => logical.graph, readDisplayGraph: () => shown.graph,
    readOptions: () => ({}), readDetails: () => details, onSelection() {} });
  const branch = display.edges.find(edge => edge.net === "y[7:4]");
  const keys = [branch, ...display.edges.filter(edge => edge.syntheticNet)].map(edge => edge.net);
  for (const key of keys) select(key);
  const visits = [logical.visits(), shown.visits()];
  for (const key of keys.toReversed()) {
    details.innerHTML = "";
    select(key);
    assert.match(details.innerHTML, /real_sum/);
  }
  assert.deepEqual([logical.visits(), shown.visits()], visits);
});

test("exact edge names, self loops and parallel members retain order across replacement, growth and graph changes", () => {
  const a = { id: "a" }, b = { id: "b" };
  const first = { id: "first", source: "a", target: "a", net: "__proto__", signalSpan: { signalId: "root" } };
  const second = { id: "second", source: "a", target: "b", net: "__proto__", signalSpan: { signalId: "root" } };
  const other = { id: "other", source: "a", target: "b", net: "root", label: "__proto__" };
  const graph = { nodes: [a], edges: [first, other] };
  assert.deepEqual(graphNetEdges(graph, "__proto__"), [first]);
  assert.deepEqual(incidentEdges(graph, "a"), [first, other]);
  assert.equal(graphNodeIndex(graph).has("b"), false);
  graph.nodes.push(b);
  assert.equal(graphNodeIndex(graph).get("b"), b);
  graph.edges.push(second);
  assert.deepEqual(graphNetEdges(graph, "__proto__"), [first, second]);
  assert.throws(() => graphNetEdges(graph, "__proto__").reverse(), TypeError);
  assert.equal(Object.isFrozen(first), false);
  assert.equal(firstSignalSpan(graph, "root"), first.signalSpan);
  graph.edges = graph.edges.toReversed();
  assert.equal(firstSignalSpan(graph, "root"), second.signalSpan);
  assert.deepEqual(incidentEdges(graph, "b"), [second, other]);
  graph.nodes = [{ ...a, label: "updated" }, b];
  assert.equal(graphNodeIndex(graph).get("a").label, "updated");
  assert.deepEqual(graphNetEdges({ nodes: [a], edges: [] }, "__proto__"), []);
  assert.deepEqual(graphNetEdges(null, "missing"), []);
});

test("failed index construction propagates the original error and leaves no partial cache entry", () => {
  const failure = new Error("unreadable endpoint");
  let fault = true;
  const graph = { edges: [{ net: "key" }, { get net() { if (fault) throw failure; return "key"; } }] };
  assert.throws(() => graphNetEdges(graph, "key"), error => error === failure);
  fault = false;
  assert.deepEqual(graphNetEdges(graph, "key"), graph.edges);
});

test("adapter inspection of older graphs invalidates both pin edges and peer labels", () => {
  const graph = { edges: display.edges.slice(), nodes: display.nodes.slice() };
  const join = graph.nodes.find(node => node.gateKind === "join");
  const rows = () => inspectNetlistBusAdapter(graph, join).busMapping.rows;
  const original = rows();
  const peer = original[0].peerTarget.id;
  graph.nodes = graph.nodes.map(node => node.id === peer ? { ...node, label: "replacement" } : node);
  assert.match(rows()[0].peerTarget.label, /replacement/);
  graph.edges = graph.edges.map(edge => edge.source === join.id ? { ...edge, net: "replaced-wire" } : edge);
  assert.equal(rows()[0].netTarget.name, "replaced-wire");
  graph.edges = graph.edges.filter(edge => edge.source !== join.id);
  assert.equal(rows()[0].peerTarget, null);
});

test("driver conflict flags follow the current diagnostics array and recover independently", () => {
  const issue = { code: "net-multiple-drivers", driverCount: 2, net: "y" };
  const graph = { nodes: [], edges: [], diagnostics: [{ ...issue, net: "other" }] };
  const read = () => inspectGraphNet(graph, "y").driverConflict;
  assert.equal(read(), undefined);
  graph.diagnostics.push(issue);
  assert.equal(read(), true);
  graph.diagnostics = [{ ...issue, driverCount: 1 }, { ...issue, net: "other" }];
  assert.equal(read(), undefined);
});
