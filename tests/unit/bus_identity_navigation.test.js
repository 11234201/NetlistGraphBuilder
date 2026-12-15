import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { queryNetlistView } from "../../src/domains/netlist/netlist_view_query.js";
import { projectForeignTerminalJoins, projectNetlistBuses, projectNetlistPath } from "../../src/domains/netlist/netlist_bus_projection.js";
import { findGraphNetEdges, findGraphPhysicalNetEdges, findGraphSyntheticBusTrunk, queryGraphSignalEdges,
  resolveGraphSignalRange } from "../../src/domains/netlist/graph_object_refs.js";
import { getCompareNetCounterpartName } from "../../src/domains/netlist/compare_objects.js";
import { netlistPathIndex, signalPathKey } from "../../src/domains/netlist/show_path.js";
import { buildDesignSearchIndex, searchDesignIndex } from "../../src/search/designSearch.js";
import { isSearchTargetInPath, resolveSearchTargetAction, resolveSearchDeclaration } from "../../src/app/searchLocatePolicy.js";
import { lostProjectedSelection } from "../../src/app/view_navigation_import.js";

const fixture = key => readFileSync(new URL(`../fixtures/multibit/identity_${key}.v`, import.meta.url), "utf8");
const range = (signalId, left, right) => ({ signalId, left, right });
const target = name => ({ kind: "net", name });
const names = (graph, query) => findGraphNetEdges(graph, query).map(edge => edge.net).sort();

function graphs(text, connectionMode = "bus", showAliases = false) {
  const design = parseVerilog(text);
  const full = buildWorkspaceGraph(design.modules.at(-1), { moduleLibrary: design.modules, connectionMode, showAliases });
  const display = (query = { mode: "whole" }) => {
    const { visibleGraph, path } = queryNetlistView(full, query, { useFanoutHubs: false });
    const graph = projectForeignTerminalJoins(connectionMode === "bus" ? projectNetlistBuses(visibleGraph, full) : visibleGraph, full);
    return path ? { ...graph, path: projectNetlistPath(graph, path) } : graph;
  };
  return { full, design, display, graph: display() };
}

test("A resolves the declared producer, physical trunk and branch without expanding a trunk into unrelated members", () => {
  const { graph, full, display } = graphs(fixture("a"));
  const [split] = graph.edges.filter(edge => edge.logicalSignalRange?.signalId === "sum");
  const [join] = graph.edges.filter(edge => edge.logicalSignalRange?.signalId === "y");
  const branch = graph.edges.find(edge => edge.net === "y[7:4]");
  assert.deepEqual(resolveGraphSignalRange(full, "sum"), range("sum", 7, 0));
  assert.deepEqual(findGraphNetEdges(graph, split.net), [split]);
  assert.deepEqual(findGraphNetEdges(graph, join.net), [join]);
  for (const candidate of [graph, { ...graph, edges: graph.edges.toReversed() }]) {
    assert.equal(findGraphNetEdges(candidate, "sum")[0], split);
    assert.equal(findGraphNetEdges(candidate, "sum[7:0]")[0], split);
    assert.equal(findGraphNetEdges(candidate, "sum[3:0]")[0], branch);
    assert.deepEqual(findGraphNetEdges(candidate, "sum[7:4]"), [split]);
    assert.deepEqual(new Set(findGraphNetEdges(candidate, "sum[3:0]")), new Set([split, branch, join]));
  }
  assert.deepEqual(findGraphPhysicalNetEdges(full, "sum[7:0]"), []);
  assert.deepEqual(findGraphPhysicalNetEdges(graph, "sum[7:0]"), []);
  assert.deepEqual(findGraphPhysicalNetEdges(full, "y [7:4]"), []);
  assert.equal(resolveSearchTargetAction(target("sum[3:0]"), graph, full), "locate");
  const empty = display({ mode: "search-first" });
  assert.equal(resolveSearchTargetAction(target("sum[3:0]"), empty, full), "focus");
  assert.equal(resolveSearchTargetAction(target("sum[7:4]"), empty, full), "unavailable");
});

test("A keeps the exact logical bits in Bits, Focused and Show Path, respecting explicit assign boundaries", () => {
  for (const mode of ["bus", "bits"]) {
    const { full, display, graph } = graphs(fixture("a"), mode);
    const original = structuredClone(full);
    const selected = ["y[4]", "y[5]", "y[6]", "y[7]"];
    assert.deepEqual(names(full, "sum[3:0]"), selected);
    assert.deepEqual(names(full, "sum[3:2]"), ["y[6]", "y[7]"]);
    assert.deepEqual(names(full, "sum[7:4]"), []);
    const focused = display({ mode: "focused", rootNodeIds: ["net:sum[3:0]"], faninDepth: 0, fanoutDepth: 0 });
    assert.ok(focused.view.rootNetIds.includes("y[7]"));
    assert.ok(!focused.view.rootNetIds.some(id => id.startsWith("bus-") || id.startsWith("c[")));
    assert.ok(findGraphNetEdges(focused, "sum[3:0]").length);
    const paths = netlistPathIndex(full);
    const starts = [paths.resolveEndpoint(target("sum[3:0]"))];
    assert.deepEqual(starts, [signalPathKey(range("sum", 3, 0))]);
    const ends = [paths.resolveEndpoint({ kind: "port", name: "y[7]" })];
    const path = display({ mode: "whole", showPath: { enabled: true, starts, ends } });
    assert.equal(path.path.status, "complete");
    assert.equal(isSearchTargetInPath(target("sum[3:0]"), path), true);
    assert.equal(isSearchTargetInPath(target("sum[7:4]"), path), false);
    assert.equal(isSearchTargetInPath(target("y[3:0]"), path), false);
    const overlay = { ...graph, path: projectNetlistPath(graph, paths.query({ enabled: true, starts, ends })) };
    assert.equal(isSearchTargetInPath(target("sum[3:0]"), overlay), true);
    assert.equal(isSearchTargetInPath(target("sum[2:1]"), overlay), false);
    assert.equal(isSearchTargetInPath(target("y[6]"), overlay), false);
    assert.deepEqual(full, original);
    const visible = graphs(fixture("a"), mode, true).full;
    assert.ok(names(visible, "sum[3:0]").every(name => name.startsWith("sum[")));
  }
});

test("switching to Bits clears a carrier-only range while preserving its wired sibling and declaration", () => {
  const { graph: bus } = graphs(fixture("a")), { graph: bits } = graphs(fixture("a"), "bits");
  const ref = localId => ({ kind: "net", documentId: "d", unitId: "t", localId });
  assert.equal(lostProjectedSelection(ref("sum[7:4]"), bus, bits), true);
  assert.equal(lostProjectedSelection(ref("sum[7:4]"), bus, { ...bits, unroutedNets: ["sum[7:4]"] }), false);
  for (const localId of ["sum[3:0]", "sum[7:0]", "sum", "y[7:4]"]) {
    assert.equal(lostProjectedSelection(ref(localId), bus, bits), false);
  }
});

test("D follows a folded source to both consumers without crossing back from one consumer to its sibling", () => {
  const bus = graphs(fixture("d")), bits = graphs(fixture("d"), "bits");
  for (const graph of [bus.graph, bus.full]) {
    assert.deepEqual(names(graph, "sum"), ["y", "z"]);
    assert.deepEqual(names(graph, "y[3:0]"), ["y"]);
    assert.deepEqual(names(graph, "z[3:0]"), ["z"]);
  }
  assert.deepEqual(names(bits.graph, "sum[3:2]"), ["y[2]", "y[3]", "z[2]", "z[3]"]);
  const other = graphs(fixture("d").replaceAll("7:0", "15:8"));
  assert.equal(getCompareNetCounterpartName(bus.graph, other.graph, "sum[7:0]"), null);
  const a = graphs(fixture("a")), aBits = graphs(fixture("a"), "bits");
  const trunk = a.graph.edges.find(edge => edge.logicalSignalRange?.signalId === "sum");
  assert.equal(getCompareNetCounterpartName(a.graph, aBits.graph, trunk.net), "sum[7:0]");
  const unrelated = { ...a.graph, edges: [{ ...trunk, logicalSignalRange: range("other", 7, 0) }] };
  assert.equal(getCompareNetCounterpartName(a.graph, unrelated, trunk.net), null);
});

test("an escaped root with slash and brackets round-trips through search, selection and Show Path as source syntax", () => {
  const text = String.raw`module t(input [0:7] a, output [3:0] y, output \x/s[0][4:7] );
    wire [0:7] \x/s[0] ; assign \x/s[0] =a; assign y=\x/s[0] [4:7]; assign \x/s[0][4:7] =a[1]; endmodule`;
  const query = String.raw`\x/s[0] [4:7]`;
  for (const mode of ["bits", "bus"]) {
    const { full, graph, design } = graphs(text, mode);
    const entries = buildDesignSearchIndex(design);
    const [hit] = searchDesignIndex(entries, query, 24, () => graph);
    const id = full.signalConnections.signalIds["x/s[0]"];
    const expected = range(id, 4, 7);
    assert.equal(hit.label, query);
    assert.deepEqual(hit.target.signalRange, expected);
    assert.deepEqual(resolveGraphSignalRange(full, query), expected);
    assert.deepEqual(resolveSearchDeclaration(searchDesignIndex(entries, query)[0].target, full), hit.target);
    assert.deepEqual(names(full, query), ["y[0]", "y[1]", "y[2]", "y[3]"]);
    assert.deepEqual(names(graph, hit.target.name), names(graph, query));
    assert.equal(resolveSearchTargetAction(hit.target, graph, full), "locate");
    assert.equal(netlistPathIndex(full).resolveEndpoint(target(query)), signalPathKey(expected));
  }
});

test("malformed folded alias evidence stays partial and replacing a projection invalidates cached matches", () => {
  const { full } = graphs(fixture("a"), "bits");
  assert.deepEqual(names(full, "sum[3]"), ["y[7]"]);
  const aliases = full.aliases;
  full.aliases = aliases.map(pair => pair.rhsRange?.signalId === "sum" && pair.rhsRange.left === 3 ?
    { ...pair, lhsRange: range("y", 7, 6) } : pair);
  const failed = queryGraphSignalEdges(full, "sum[3]");
  assert.equal(failed.partial, true);
  assert.deepEqual(failed.edges, []);
  assert.ok(failed.diagnostics.some(item => item.code === "interval.alias-width-mismatch" && item.operation && item.partial));
  full.aliases = aliases;
  assert.deepEqual(names(full, "sum[3]"), ["y[7]"]);
  full.edges = full.edges.filter(edge => edge.net !== "y[7]");
  assert.deepEqual(names(full, "sum[3]"), []);
});

test("overlapping drivers retain separate actual folded heads", () => {
  const text = "module t(input [3:0] a,b,output [3:0] y); assign y=a; assign y=b; endmodule";
  for (const mode of ["bus", "bits"]) {
    const { full, graph } = graphs(text, mode);
    for (const candidate of [full, graph]) for (const name of ["a", "b"]) {
      const { members } = queryGraphSignalEdges(candidate, name + "[2]");
      assert.equal(members.length, 1);
      assert.equal(members[0].source, mode === "bits" ? `input:${name}_2_` : "input:" + name);
    }
  }
});

test("lost conflict records cannot make both merged drivers match one folded source", () => {
  const { full } = graphs("module t(input [3:0] a,b,output [3:0] y); assign y=a; assign y=b; endmodule", "bits");
  assert.ok(full.signalConnections.conflicts.length);
  const recordBudget = { stage: "collection", maximumRecords: 100000, acceptedRecords: 100000, demandAtLeast: 100001 };
  const graph = projectNetlistBuses({ ...full, signalConnections: {
    drivers: [], loads: [], aliases: [], wiring: [], conflicts: [], signalIds: {}, diagnostics: [], recordBudget
  } });
  const branches = graph.edges.filter(edge => edge.signalSpan?.signalId === "y" && edge.logicalEdgeIds?.length === 4);
  assert.equal(branches.length, 2);
  const physical = findGraphPhysicalNetEdges(graph, "y[0]");
  for (const edge of branches) {
    assert.ok(physical.includes(edge));
    const source = graph.nodes.find(node => node.id === edge.source);
    // The projected edge carries the folded head for the first merged bit.
    const result = queryGraphSignalEdges(graph, range(source.ref.name, 0, 0));
    assert.deepEqual(result.members, [edge]);
    assert.equal(result.partial, true);
    assert.equal(result.diagnostics[0].code, "interval.record-limit");
    assert.deepEqual(result.diagnostics[0].recordBudget, recordBudget);
  }
});

test("folded navigation rechecks old collection warnings and restored evidence on the same graph", () => {
  const { full } = graphs("module t(input [3:0] a,output [3:0] y); assign y=a; endmodule", "bits");
  const graph = projectNetlistBuses(full);
  const facts = graph.signalConnections;
  const read = () => queryGraphSignalEdges(graph, "a[2]");
  const complete = read();
  assert.equal(complete.partial, false);
  assert.equal(complete.members.length, 1);
  facts.diagnostics.push({ code: "interval.record-limit", partial: true });
  const legacy = read();
  assert.equal(legacy.partial, true);
  assert.deepEqual(legacy.diagnostics[0].recordBudget, { stage: "collection" });
  assert.deepEqual(legacy.members, complete.members);
  facts.diagnostics.pop();
  assert.deepEqual(read(), complete);
  facts.recordBudget = { stage: "collection" };
  assert.equal(read().partial, true);
  delete facts.recordBudget;
  assert.deepEqual(read(), complete);
});

test("repeated trunk and selection lookups reuse the graph index until the backing edge list changes", () => {
  const { graph } = graphs(fixture("a"));
  const trunk = graph.edges.find(edge => edge.logicalSignalRange?.signalId === "sum");
  let visits = 0;
  const edges = new Proxy(graph.edges, { get(target, key, receiver) {
    if (typeof key === "string" && /^\d+$/.test(key)) visits++;
    return Reflect.get(target, key, receiver);
  } });
  const indexed = { ...graph, edges };
  assert.equal(findGraphSyntheticBusTrunk(indexed, trunk.net), trunk);
  assert.deepEqual(resolveGraphSignalRange(indexed, "sum[3:0]"), range("sum", 3, 0));
  assert.equal(findGraphNetEdges(indexed, "sum")[0], trunk);
  const first = visits;
  for (let i = 0; i < 10; i++) {
    assert.equal(findGraphSyntheticBusTrunk(indexed, trunk.net), trunk);
    assert.equal(findGraphNetEdges(indexed, "sum")[0], trunk);
  }
  assert.equal(visits, first);
  assert.ok(first > 0);
  indexed.edges = edges.filter(edge => edge !== trunk);
  assert.equal(findGraphSyntheticBusTrunk(indexed, trunk.net), null);
});
