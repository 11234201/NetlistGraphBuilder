import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { projectNetlistBuses, projectNetlistPath } from "../../src/domains/netlist/netlist_bus_projection.js";
import { createSignalIntervalIndex } from "../../src/netlist/signal_interval_index.js";
import { getSignalConnectionQuery } from "../../src/netlist/signal_connection_query.js";
import { createCompactSignalDisplayPlan } from "../../src/netlist/compact_signal_display.js";
import { netlistPathIndex, signalPathKey } from "../../src/domains/netlist/show_path.js";
import { createNetlistReconvergenceScope } from "../../src/domains/netlist/reconvergence_scope.js";
import { createCellRecognitionReporter } from "../../src/app/cell_recognition_log.js";
import { createProcessLog } from "../../src/app/processLog.js";
import Elk from "../../vendor/elkjs-0.11.1/lib/elk.bundled.js";
import { measureNetlistGraph } from "../../src/domains/netlist/measure_graph.js";
import { MeasuredAnchorLayoutProvider } from "../../src/layout/measured_anchor_layout.js";
import { MeasuredElkLayoutProvider } from "../../src/layout/measured_elk_layout.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";

const sourceFor = (kind, left, right) => `module t(input [65536:0] a,output [${left - right}:0] y);
  ${kind === "assign" ? `assign y=a[${left}:${right}];` : `OP_BUF u(.A(a[${left}:${right}]),.Y(y));`} endmodule`;
const graphFor = (source, options) => buildWorkspaceGraph(parseVerilog(source).modules[0], options);

for (const kind of ["assign", "pin"]) for (const [left, right] of [[31, 0], [60000, 50000]]) {
  test(`compact ${kind} [${left}:${right}] retains a real bounded source route in bus and bits modes`, () => {
    const module = parseVerilog(sourceFor(kind, left, right)).modules[0], before = JSON.stringify(module);
    for (const showAliases of [true, false]) {
      const graph = buildWorkspaceGraph(module, { showAliases });
      assert.equal(graph.nodes.some(node => node.kind === "implicit"), false);
      assert.equal(graph.diagnostics.some(item => item.code === "connection-width-mismatch" || item.code === "net-unresolved-driver"), false);
      const fragment = graph.nodes.find(node => node.signalFragment);
      assert.ok(fragment);
      assert.deepEqual([fragment.signalFragment.signalId, fragment.signalFragment.left, fragment.signalFragment.right], ["a", left, right]);
      assert.deepEqual([fragment.signalFragment.sourcePositions.left, fragment.signalFragment.sourcePositions.right], [65536 - left, 65536 - right]);
      assert.equal(graph.nodes.filter(node => node.signalFragment).length, 1);
      assert.ok(graph.nodes.length <= 4 && graph.edges.length <= 3);
      assert.ok(graph.edges.some(edge => edge.source === "input:a" && edge.target === fragment.id));
      const index = createSignalIntervalIndex(graph.signalConnections);
      const drivers = index.queryDrivers({ signalId: "y", left: left - right, right: 0 });
      assert.equal(drivers.partial, false);
      assert.equal(drivers.matches.length, 1);
      assert.equal(drivers.stats.materializedBits, 0);
      assert.equal(drivers.matches[0].endpoint.nodeId, kind === "assign" ? "input:a" : "cell:u");
      const loads = index.queryLoads({ signalId: "a", left, right });
      assert.equal(loads.partial, false);
      assert.equal(loads.matches.length, 1);
      assert.deepEqual(loads.matches[0].requested, { left, right });
      for (const projected of [graph, projectNetlistBuses(graph)]) {
        const branch = projected.edges.find(edge => edge.source === fragment.id);
        assert.ok(branch);
        assert.equal(branch.signalSpan.width, left - right + 1);
        assert.deepEqual([fragment.signalFragment.left, fragment.signalFragment.right], [left, right]);
        const path = projectNetlistPath(projected, netlistPathIndex(graph).query({ enabled: true, starts: ["input:a"], ends: ["output:y"] }));
        assert.equal(path.status, "complete");
        assert.ok(path.nodeIds.has(fragment.id));
        assert.ok(path.edgeIds.size >= 2);
      }
      assert.equal((graph.aliases || []).some(alias => alias.lhs === "y" && alias.rhs === "a"), false);
    }
    assert.equal(JSON.stringify(module), before);
  });
}

test("an unrelated source bit cannot traverse a compact trunk as a proven slice path", () => {
  const graph = graphFor(sourceFor("assign", 31, 0), { showAliases: true });
  const path = netlistPathIndex(graph).query({ enabled: true,
    starts: [signalPathKey({ signalId: "a", left: 40000, right: 40000 })], ends: ["output:y"] });
  assert.equal(path.status, "partial");
  assert.equal(path.starts[0].reachable, false);
  assert.equal(path.edgeIds.size, 0);
  assert.equal(path.nodeIds.size, 0);
  const logical = createSignalIntervalIndex(graph.signalConnections).queryLoads({ signalId: "a", left: 40000, right: 40000 });
  assert.deepEqual(logical.matches, []);
  assert.equal(logical.partial, false);
  const physical = getSignalConnectionQuery(graph).queryDrivers({ signalId: "y", left: 0, right: 0 });
  assert.equal(physical.partial, true);
  assert.equal(physical.matches[0].proof.kind, "boundary");
});

test("overlapping physical drivers remain partial and report bounded compact display diagnostics", () => {
  const graph = graphFor(`module t(input [65536:0] a,b,output [31:0] y);
    OP_BUF conflict(.A(b),.Y(a)); assign y=a[31:0]; endmodule`, { showAliases: true });
  assert.ok(graph.diagnostics.some(item => item.code === "compact-display-source-ambiguous"));
  assert.equal(graph.nodes.some(node => node.signalFragment), false);
  assert.equal(graph.nodes.some(node => node.kind === "implicit" && node.ref?.name === "y"), false);
  const logical = createSignalIntervalIndex(graph.signalConnections).queryDrivers({ signalId: "y", left: 31, right: 0 });
  assert.ok(logical.segments.every(segment => segment.count === 2));
  const path = netlistPathIndex(graph).query({ enabled: true, starts: ["input:a"], ends: ["output:y"] });
  assert.equal(path.status, "partial");
  assert.equal(path.edgeIds.size, 0);
  const reporter = createCellRecognitionReporter(), process = createProcessLog();
  const sink = (level, phase, message, details) => process.append({ level, phase, message, details });
  const context = { document: { documentId: "d", sourceRevision: 7 }, side: "right", provider: "native-layered", requestId: 3 };
  reporter(sink, graph, context); reporter(sink, graph, context);
  const rows = process.entries().filter(entry => entry.details.operation === "netlist.connections.resolve");
  assert.equal(rows.length, 1);
  assert.ok(rows[0].details.diagnostics.some(item => item.code === "compact-display-source-ambiguous"));
  const json = process.toJsonLines().split("\n").map(line => JSON.parse(line));
  assert.ok(json.some(row => row.details.side === "right" && row.details.documentRevision === 7 && row.details.diagnostics.some(item => item.code === "compact-display-source-ambiguous")));
  assert.doesNotThrow(() => reporter(() => { throw new Error("sink"); }, graph, { ...context, side: "left" }));
});

test("compact lookup is bounded by records, steps and fragment count without bit expansion", () => {
  const endpoint = { rootName: "a", left: 65536, right: 0, width: 65537 };
  const selected = { rootName: "a", left: 31, right: 0, width: 32, compactRange: true };
  const drivers = new Map([["a", [{ nodeId: "source", pin: "Z" }]]]), endpoints = new Map([["a", endpoint]]), signals = { a: "a" };
  const before = JSON.stringify([...drivers]);
  const budget = createCompactSignalDisplayPlan(drivers, endpoints, signals, { maximumFragments: 0 });
  const partial = budget.connect(selected, [{ nodeId: "load", pin: "A" }]);
  assert.equal(partial.partial, true);
  assert.deepEqual(partial.edges, []);
  assert.equal(partial.diagnostics[0].code, "compact-display-budget");
  assert.equal(partial.diagnostics[0].reason, "fragments");
  for (const [option, reason] of [["maximumRecords", "records"], ["maximumQuerySteps", "steps"],
    ["maximumFragments", "fragments"], ["maximumEdges", "edges"]]) {
    const limited = createCompactSignalDisplayPlan(drivers, endpoints, signals, { [option]: 0 });
    for (let i = 0; i < 2; i++) {
      const failed = limited.connect(selected, [{ nodeId: "load", pin: "A" }]);
      assert.equal(failed.partial, true);
      assert.equal(failed.diagnostics.length, i === 0 ? 1 : 0);
    }
    assert.equal(limited.stats().limits[reason], 2);
    assert.equal(limited.stats().edges, 0);
  }
  assert.equal(budget.stats().materializedBits, 0);
  const plan = createCompactSignalDisplayPlan(drivers, endpoints, signals);
  const first = plan.connect(selected, [{ nodeId: "load", pin: "A" }]);
  const second = plan.connect(selected, [{ nodeId: "other", pin: "B" }]);
  assert.equal(first.nodes.length, 1);
  assert.equal(second.nodes.length, 0);
  assert.equal(plan.stats().fragments, 1);
  assert.ok(plan.stats().querySteps < 20);
  assert.equal(JSON.stringify([...drivers]), before);
});

test("a known over-budget explicit bit pin gets one real slice route and an invalid bit remains unresolved", () => {
  const graph = graphFor("module t(input[65536:0]a,output y);BUF u(.A(a[40000]),.Y(y));endmodule");
  const fragment = graph.nodes.find(node => node.signalFragment);
  assert.ok(fragment);
  assert.equal(fragment.busWidth, 1);
  assert.deepEqual([fragment.signalFragment.left, fragment.signalFragment.right], [40000, 40000]);
  assert.ok(graph.edges.some(edge => edge.target === "cell:u" && edge.signalSpan?.left === 40000 && edge.signalSpan.right === 40000));
  assert.equal(graph.nodes.some(node => node.kind === "implicit"), false);
  const pin = graph.nodes.find(node => node.id === "cell:u");
  assert.equal(pin.portDescriptors.find(port => port.pin === "A").connectionIssue, undefined);
  const invalid = graphFor("module t(input[65536:0]a,output y);BUF u(.A(a[70000]),.Y(y));endmodule");
  assert.ok(invalid.diagnostics.some(item => item.code === "vector-range-invalid"));
  assert.equal(invalid.nodes.some(node => node.signalFragment), false);
});

test("ambiguous compact cell inputs reconstruct missing endpoint metadata without choosing an exact-key driver", () => {
  const graph = graphFor(`module t(input [65536:0] a,input [31:0] b,output [31:0] y);
    OP_BUF overlap(.A(b),.Y(a[31:0])); OP_BUF target(.A(a[31:0]),.Y(y)); endmodule`);
  const target = graph.nodes.find(node => node.id === "cell:target");
  assert.ok(graph.diagnostics.some(item => item.code === "compact-display-source-ambiguous"));
  assert.ok(target.pinEndpoints.some(pin => pin.rawPin === "A" && pin.unresolved));
  assert.equal(target.portDescriptors.find(port => port.pin === "A").connectionIssue, "vector-width-limit");
  assert.equal(graph.edges.some(edge => edge.target === target.id && edge.targetPin === "A"), false);
  const path = netlistPathIndex(graph).query({ enabled: true, starts: ["input:a"], ends: ["output:y"] });
  assert.equal(path.status, "partial");
  assert.equal(path.edgeIds.size, 0);
  const inout = graphFor("module t(inout[65536:0]a,output[31:0]y);assign y=a[31:0];endmodule");
  assert.equal(inout.nodes.some(node => node.signalFragment), false);
  assert.ok(inout.diagnostics.some(item => item.code === "compact-display-source-partial"));
});

test("two compact slices share their actual whole source and pass AL and ELK hard routing", async () => {
  const module = parseVerilog(`module t(input[65536:0]a,output[31:0]y,output[10000:0]z);
    assign y=a[31:0];assign z=a[60000:50000];endmodule`).modules[0];
  const graph = buildWorkspaceGraph(module, { showAliases: false });
  assert.equal(graph.nodes.filter(node => node.signalFragment).length, 2);
  assert.equal(graph.nodes.length, 5);
  assert.equal(graph.edges.length, 4);
  const trunks = graph.edges.filter(edge => edge.source === "input:a");
  assert.equal(trunks.length, 2);
  assert.ok(trunks.every(edge => edge.net === "a"));
  for (const displayed of [graph, projectNetlistBuses(graph)]) for (const provider of [new MeasuredAnchorLayoutProvider(), new MeasuredElkLayoutProvider({ elkFactory: () => new Elk() })]) {
    const positioned = await provider.layoutMeasured(measureNetlistGraph(displayed));
    assert.equal(positioned.layoutStatus, "routed", provider.id);
    assert.equal(positioned.validationMetrics.total, 0, provider.id);
    assert.deepEqual(validateLayoutGraph(positioned), [], provider.id);
    assert.equal(positioned.edges.length, displayed.edges.length);
  }
});

const joinedSource = selected => `module t(input[32768:0]a,input[32767:0]b,output[${selected === "w" ? 65536 : 50000}:0]y);
  wire[65536:0]w;assign w[65536:32768]=a;assign w[32767:0]=b;assign y=${selected};endmodule`;
function reaches(graph, from, to) {
  const outgoing = new Map(), seen = new Set([from]), queue = [from];
  for (const edge of graph.edges) { if (!outgoing.has(edge.source)) outgoing.set(edge.source, []); outgoing.get(edge.source).push(edge.target); }
  for (let cursor = 0; cursor < queue.length; cursor++) for (const next of outgoing.get(queue[cursor]) || []) if (!seen.has(next)) { seen.add(next); queue.push(next); }
  return seen.has(to);
}

test("disjoint known wide drivers compose one positional Join and survive visible and folded aliases", async () => {
  for (const selected of ["w", "w[50000:0]"]) for (const showAliases of [true, false]) {
    const graph = graphFor(joinedSource(selected), { showAliases });
    assert.equal(graph.nodes.some(node => node.kind === "implicit"), false);
    assert.equal(graph.diagnostics.some(item => item.operation === "netlist.compact-display"), false);
    const join = graph.nodes.find(node => node.signalJoin);
    assert.ok(join);
    assert.equal(join.signalJoin.connections.length, 2);
    const { model } = createNetlistReconvergenceScope(graph, graph);
    const joinDriver = `driver:${JSON.stringify([join.id, "Z"])}`;
    assert.ok(model.reasons.includes("compact-display-boundary"));
    assert.ok(model.nodes.some(({ id, role }) => id === join.id && role === "boundary"));
    assert.ok(model.nodes.some(({ id }) => id === joinDriver));
    assert.ok(model.edges.every(({ target }) => target !== joinDriver));
    assert.deepEqual(join.signalJoin.connections.map(item => item.position), selected === "w" ? [0, 32769] : [0, 17233]);
    assert.deepEqual(join.signalJoin.connections.map(item => [item.left, item.right]), selected === "w" ? [[65536, 32768], [32767, 0]] : [[50000, 32768], [32767, 0]]);
    assert.equal(graph.edges.filter(edge => edge.target === join.id).length, 2);
    assert.equal(new Set(graph.edges.filter(edge => edge.target === join.id).map(edge => edge.net)).size, 2);
    for (const source of ["input:a", "input:b"]) {
      assert.equal(reaches(graph, source, "output:y"), true);
      const path = netlistPathIndex(graph).query({ enabled: true, starts: [source], ends: ["output:y"] });
      assert.equal(path.status, "partial");
      assert.equal(path.starts[0].reachable, false);
      assert.equal(path.edgeIds.size, 0);
    }
    const logical = createSignalIntervalIndex(graph.signalConnections).queryDrivers({ signalId: "y", left: selected === "w" ? 65536 : 50000, right: 0 });
    assert.equal(logical.partial, false);
    assert.deepEqual(new Set(logical.matches.map(match => match.endpoint.nodeId)), new Set(["input:a", "input:b"]));
    if (!showAliases) for (const provider of [new MeasuredAnchorLayoutProvider(), new MeasuredElkLayoutProvider({ elkFactory: () => new Elk() })]) {
      const displayed = projectNetlistBuses(graph);
      const positioned = await provider.layoutMeasured(measureNetlistGraph(displayed));
      assert.equal(positioned.layoutStatus, "routed", `${selected} ${provider.id}`);
      assert.equal(positioned.validationMetrics.total, 0, provider.id);
      assert.ok(positioned.edges.every(edge => edge.points.length >= 2));
      assert.deepEqual(validateLayoutGraph(positioned), [], `${selected} ${provider.id}`);
    }
  }
});

test("a wide driver gap stays an explicit partial boundary and a downstream Join lane cannot invent reachability", () => {
  const gap = graphFor(`module t(input[32767:0]a,b,output[65536:0]y);wire[65536:0]w;
    assign w[65536:32769]=a;assign w[32767:0]=b;assign y=w;endmodule`, { showAliases: false });
  assert.equal(gap.nodes.some(node => node.kind === "implicit"), false);
  assert.ok(gap.diagnostics.some(item => item.code === "compact-display-source-partial"));
  assert.equal(gap.nodes.some(node => node.signalJoin), false);
  assert.equal(netlistPathIndex(gap).query({ enabled: true, starts: ["input:a"], ends: ["output:y"] }).status, "partial");
  assert.deepEqual(createSignalIntervalIndex(gap.signalConnections).queryDrivers({ signalId: "y", left: 32768, right: 32768 }).matches, []);
  const lane = graphFor(`module t(input[32768:0]a,input[32767:0]b,output[65536:0]y,output[31:0]z);
    wire[65536:0]w;assign w[65536:32768]=a;assign w[32767:0]=b;assign y=w;assign z=y[31:0];endmodule`, { showAliases: false });
  const logical = createSignalIntervalIndex(lane.signalConnections).queryDrivers({ signalId: "z", left: 31, right: 0 });
  assert.deepEqual(logical.matches.map(match => match.endpoint.nodeId), ["input:b"]);
  const path = netlistPathIndex(lane).query({ enabled: true, starts: ["input:a"], ends: ["output:z"] });
  assert.equal(path.status, "partial");
  assert.equal(path.starts[0].reachable, false);
  assert.equal(path.edgeIds.size, 0);
});

test("an unrelated invalid selector cannot poison a valid compact driver and escaped slice labels remain distinct", () => {
  const graph = graphFor(`module t(input[65536:0]a,output[31:0]y,output bad);
    BUF broken(.A(a[70000]),.Y(bad));assign y=a[31:0];endmodule`, { showAliases: true });
  assert.ok(graph.nodes.some(node => node.signalFragment));
  assert.equal(graph.diagnostics.some(item => item.operation === "netlist.compact-display"), false);
  assert.equal(netlistPathIndex(graph).query({ enabled: true, starts: ["input:a"], ends: ["output:y"] }).status, "complete");
  const escaped = graphFor(String.raw`module t(input[65536:0] \a.b , input \a.b[31:0] ,output[31:0]y);assign y=\a.b [31:0];endmodule`);
  const fragment = escaped.nodes.find(node => node.signalFragment), scalar = escaped.nodes.find(node => node.kind === "input" && node.ref?.rootName === "a.b[31:0]");
  assert.ok(fragment);
  assert.ok(scalar);
  assert.match(fragment.label, /\\a\.b \[31:0\]/);
  assert.notEqual(fragment.label, scalar.label);
  assert.equal(escaped.edges.some(edge => edge.source === scalar.id && edge.target === fragment.id), false);
});

test("compact batch budget allocation depends on canonical request keys rather than source order", () => {
  const endpoints = new Map([["a", { rootName: "a", left: 65536, right: 0, width: 65537 }]]);
  const requests = [31, 63].map(left => ({ net: `a[${left}:${left - 31}]`,
    endpoint: { name: `a[${left}:${left - 31}]`, rootName: "a", left, right: left - 31, width: 32, compactRange: true },
    loads: [{ nodeId: `load:${left}`, pin: "A" }] }));
  const run = values => createCompactSignalDisplayPlan(new Map([["a", [{ nodeId: "source", pin: "Z" }]]]), endpoints, { a: "a" }, { maximumFragments: 1 }).connectAll(values)
    .map(({ request, planned }) => ({ net: request.net, partial: planned.partial, nodes: planned.nodes.map(node => node.id), diagnostics: planned.diagnostics }));
  assert.deepEqual(run(requests), run([...requests].reverse()));
  assert.equal(run(requests).filter(item => item.partial).length, 1);
});

test("known whole drivers are validated against partial writers without changing unambiguous wide aliases", () => {
  for (const showAliases of [true, false]) {
    const graph = graphFor(`module t(input[65536:0]a,input[31:0]b,output[65536:0]y);
      OP_BUF overlap(.A(b),.Y(a[31:0]));assign y=a;endmodule`, { showAliases });
    assert.ok(graph.diagnostics.some(item => item.code === "compact-display-source-ambiguous"));
    assert.equal(graph.nodes.some(node => node.kind === "implicit"), false);
    const path = netlistPathIndex(graph).query({ enabled: true, starts: ["input:a"], ends: ["output:y"] });
    assert.equal(path.status, "partial");
    assert.equal(path.starts[0].reachable, false);
    assert.equal(path.edgeIds.size, 0);
    const logical = createSignalIntervalIndex(graph.signalConnections).queryDrivers({ signalId: "y", left: 31, right: 0 });
    assert.ok(logical.segments.every(segment => segment.count === 2));
    for (const last of [65535, 65536]) {
      const source = `module t(input[${last}:0]a,output[${last}:0]y);assign y=a;endmodule`;
      const positive = graphFor(source, { showAliases, connectionMode: "bits" });
      assert.equal(positive.nodes.length, showAliases ? 3 : 2);
      assert.equal(positive.edges.length, showAliases ? 2 : 1);
      assert.equal(positive.nodes.some(node => node.signalJoin || node.signalFragment || node.compactDisplayIssue), false);
      assert.equal(positive.diagnostics.some(item => item.operation === "netlist.compact-display"), false);
      assert.equal(netlistPathIndex(positive).query({ enabled: true, starts: ["input:a"], ends: ["output:y"] }).status, "complete");
    }
  }
});
