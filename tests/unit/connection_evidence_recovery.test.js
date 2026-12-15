import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { readRemoteInspection } from "../../src/app/remote_netlist_inspection.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { getSignalConnectionQuery } from "../../src/netlist/signal_connection_query.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

// Only this copy of the collector rejects the third record. The compact
// display index, the query service and every other graph keep their limits.
async function smallCollector() {
  const graph = new URL("../../src/netlist/graph.js?small-collector", import.meta.url);
  const collector = new URL("./graph_signal_connections.js?small-collector", graph);
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === graph.href && specifier === "./graph_signal_connections.js") {
        return { url: collector.href, shortCircuit: true };
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url !== collector.href) return next(url, context);
      const source = readFileSync(collector, "utf8");
      const site = "const maximumRecords = SIGNAL_INTERVAL_POLICY.maximumRecords;";
      assert.equal(source.split(site).length, 2);
      return { format: "module", source: source.replace(site, "const maximumRecords = 2;"), shortCircuit: true };
    }
  });
  try { return (await import(graph.href)).buildSchematicGraph; }
  finally { hook.deregister(); }
}

const limitedGraph = await smallCollector();
const budget = { stage: "collection", maximumRecords: 2, acceptedRecords: 2, demandAtLeast: 3 };
const parse = source => parseVerilog(source).modules[0];

test("compact slices retain independent physical proof after all interval identities are discarded", () => {
  for (const body of ["assign y=a[31:0];", "OP_BUF u(.A(a[31:0]),.Y(y));"]) {
    const module = parse("module t(input [65536:0] a,output [31:0] y); " + body + " endmodule");
    const expected = buildSchematicGraph(module);
    assert.equal(expected.signalConnections.recordBudget, undefined);
    const graph = limitedGraph(module);
    assert.deepEqual(graph.signalConnections.recordBudget, budget);
    assert.deepEqual(graph.signalConnections.signalIds, {});
    assert.deepEqual(graph.edges, expected.edges);
    assert.equal(graph.nodes.some(node => node.kind === "implicit"), false);
    assert.equal(graph.diagnostics.some(item => item.code === "net-unresolved-driver"), false);
    const fragment = graph.nodes.find(node => node.signalFragment);
    assert.equal(fragment.signalFragment.signalId, "a");
    assert.ok(graph.edges.some(edge => edge.source === "input:a" && edge.target === fragment.id));
    const query = getSignalConnectionQuery(graph);
    assert.equal(query.resolveRange("a[31:0]"), null);
    assert.equal(query.queryDrivers({ signalId: "a", left: 31, right: 0 }).partial, true);
  }
});

test("independent compact lookup still refuses an ambiguous source on an exact slice", () => {
  const graph = limitedGraph(parse(`module t(input [65536:0] a,input [31:0] b,output [31:0] y);
    OP_BUF overlap(.A(b),.Y(a[31:0])); OP_BUF target(.A(a[31:0]),.Y(y)); endmodule`));
  assert.deepEqual(graph.signalConnections.recordBudget, budget);
  assert.ok(graph.diagnostics.some(item => item.code === "compact-display-source-ambiguous" && item.partial));
  assert.ok(!graph.edges.some(edge => edge.target === "cell:target" && edge.targetPin === "A"));
});

test("recovered compact identities keep escaped roots separate from selector lookalikes", () => {
  const module = parse(String.raw`module t(input [1:0] a,input [65536:0] \a[0] ,output [31:0] y);
    assign y=\a[0] [31:0]; endmodule`);
  const expected = buildSchematicGraph(module).signalConnections.signalIds["a[0]"];
  assert.ok(expected && expected !== "a[0]");
  const graph = limitedGraph(module);
  assert.deepEqual(graph.signalConnections.recordBudget, budget);
  assert.equal(graph.nodes.find(node => node.signalFragment).signalFragment.signalId, expected);
});

function read(graph, name, net, opts = {}, side = null) {
  return readRemoteInspection({ name: "inspect " + name, args: ["net:" + net], opts },
    { full: graph, graph, documentId: "design", moduleName: "t", sourceRevision: 1, side });
}

test("remote connection pages and detail tabs distinguish missing interval evidence from empty results", () => {
  const module = parse("module t(input [1:0] a,output [1:0] y); assign y=a; endmodule");
  const graph = limitedGraph(module);
  const before = structuredClone(graph);
  const page = read(graph, "connections", "y", { group: "driver" }, "right");
  assert.equal(page.object.side, "B");
  assert.equal(page.total, 1);
  const empty = read(graph, "connections", "y[0]", { group: "driver" });
  assert.equal(empty.total, 0);
  for (const result of [page, empty, read(graph, "show", "y"), read(graph, "show", "y[0]", { tab: "connections" })]) {
    assert.equal(result.partial, true);
    assert.deepEqual(result.recordBudget, budget);
  }
  assert.deepEqual(graph, before);
  const complete = read(buildSchematicGraph(module), "connections", "y", { group: "driver" });
  assert.deepEqual(complete.items.map(row => row.net), page.items.map(row => row.net));
  assert.equal(complete.partial, undefined);
  assert.equal(complete.recordBudget, undefined);
  const repeated = buildSchematicGraph(parse("module t(input [1:0] a,output [3:0] y); assign y={2{a}}; endmodule"));
  const boundary = read(repeated, "connections", "y[3:0]");
  assert.equal(boundary.partial, true);
  assert.equal(boundary.recordBudget, undefined);
});
