import assert from "node:assert/strict";
import test from "node:test";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { MAX_MULTI_DRIVER_EDGES, MULTI_DRIVER_LIMIT_CODE, planMultiDriverEdges } from "../../src/netlist/multi_driver_budget.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { inspectGraphNet } from "../../src/analysis/graphInspector.js";
import { selectWorkspaceGraphView } from "../../src/app/graphWorkspace.js";
import { netlistPathIndex } from "../../src/domains/netlist/show_path.js";
import { createWorkspaceRenderController } from "../../src/app/workspace_render_controller.js";
import { restoreWorkerError, serializeWorkerError } from "../../src/foundation/worker_error.js";

const terminal = (nodeId, pin = "io") => ({ nodeId, pin });
const generated = (count, prefix) => Array.from({ length: count }, (_, i) => terminal(prefix + i));

function plan(groups, compact = new Map()) {
  return planMultiDriverEdges("top", groups.map(([net]) => net),
    new Map(groups.map(([net, drivers]) => [net, drivers])),
    new Map(groups.map(([net, , loads]) => [net, loads])), compact);
}

test("exact same-pin exclusions and repeated terminals straddle the aggregate edge budget", () => {
  const edge = ["one", [terminal("same"), terminal("same", "other")], [terminal("same")]];
  const square = ["square", generated(512, "d"), generated(512, "l")];
  assert.equal(plan([square]).get("square").demand.edgeCount, MAX_MULTI_DRIVER_EDGES);
  const below = structuredClone(square);
  below[2][0] = terminal("d0");
  assert.equal(plan([below]).get("square").demand.edgeCount, MAX_MULTI_DRIVER_EDGES - 1);
  assert.equal(plan([below, edge]).get("one").demand.edgeCount, 1);
  for (const groups of [[square, edge], [edge, square]]) {
    assert.throws(() => plan(groups), {
      code: MULTI_DRIVER_LIMIT_CODE, diagnostic: { moduleName: "top", net: "square", netCount: 2,
        driverCount: 512, loadCount: 512, edgeCount: MAX_MULTI_DRIVER_EDGES,
        requestedEdges: MAX_MULTI_DRIVER_EDGES + 1, maximumEdges: MAX_MULTI_DRIVER_EDGES }
    });
    // Independently handled compact ranges do not materialize this product.
    assert.equal(plan(groups, new Map([["square", { handled: true }]])).size, 1);
  }
  const shared = terminal("name:with:separators", "io");
  const repeated = ["many", Array(10000).fill(shared), [...Array(10000).fill(shared), terminal("name", "with:separators:io")]];
  assert.equal(plan([repeated]).get("many").demand.edgeCount, 10000);
});

test("multi-driver warning, Focused projection, Inspector and Show Path agree regardless of source order", () => {
  const cells = ["BUF X(.A(a),.Y(z));", "BUF Y(.A(b),.Y(z));"];
  for (const order of [cells, cells.toReversed()]) {
    const module = parseVerilog(`module top(input a,b,output z); ${order.join("\n")} endmodule`).modules[0];
    const before = structuredClone(module);
    const graph = buildSchematicGraph(module);
    const warning = graph.diagnostics.find(item => item.code === "net-multiple-drivers");
    assert.deepEqual([warning.net, warning.driverCount, warning.loadCount, warning.edgeCount], ["z", 2, 1, 2]);
    const focused = selectWorkspaceGraphView(graph, {
      viewMode: "focused", rootNodeIds: ["net:z"], faninDepth: 0, fanoutDepth: 0
    });
    assert.deepEqual(focused.edges.filter(edge => edge.net === "z").map(edge => edge.source).sort(), ["cell:X", "cell:Y"]);
    assert.deepEqual(focused.view.netRootDiagnostics[0].diagnostics, ["multiple-drivers"]);
    const inspection = inspectGraphNet(graph, "z");
    assert.equal(inspection.driverConflict, true);
    assert.equal(inspection.connections.filter(row => row.pin === "driver").length, 2);
    const query = netlistPathIndex(graph).query({ enabled: true, starts: ["input:a"], ends: ["output:z"] });
    assert.equal(query.status, "partial");
    assert.ok(query.reasons.includes("multiple-drivers"));
    assert.deepEqual(module, before);
  }
});

test("inout endpoints exclude only exact self-pairs and preserve every real pin occurrence", () => {
  const library = parseVerilog(`module top(); wire bus;
    tap a(.io(bus),.io(bus),.io(bus),.other(bus)); tap b(.io(bus)); endmodule
    module tap(inout io,other); endmodule`).modules;
  const graph = buildSchematicGraph(library[0], { moduleLibrary: library });
  const endpoints = ["cell:a.io", "cell:a.io", "cell:a.io", "cell:a.other", "cell:b.io"];
  const expected = endpoints.flatMap(driver => endpoints.filter(load => load !== driver).map(load => [driver, load]));
  const observed = graph.edges.map(edge => [edge.source + "." + edge.sourcePin, edge.target + "." + edge.targetPin]);
  assert.deepEqual(observed, expected);
  assert.equal(graph.diagnostics.find(item => item.code === "net-multiple-drivers").edgeCount, expected.length);
});

test("a graph-wide inout rejection is stable under permutations and bypasses layout fallback", () => {
  const taps = ["z", "a"].flatMap(net => Array.from({ length: 363 }, (_, i) => `tap ${net}${i}(.io(${net}));`));
  let original;
  for (const order of [taps, taps.toReversed()]) {
    const library = parseVerilog(`module top(); wire a,z;
      ${order.join("\n")} endmodule module tap(inout io); endmodule`).modules;
    assert.throws(() => buildSchematicGraph(library[0], { moduleLibrary: library }), error => {
      assert.equal(error.code, MULTI_DRIVER_LIMIT_CODE);
      assert.equal(error.diagnostic.net, "a");
      assert.equal(error.diagnostic.requestedEdges, 2 * 363 * 362);
      if (original) assert.deepEqual(error.diagnostic, original.diagnostic);
      original = error;
      return true;
    });
  }
  const failure = restoreWorkerError(serializeWorkerError(original));
  const logs = [], rejected = [], messages = [];
  const controller = createWorkspaceRenderController({
    state: { compare: { active: false }, currentModule: { name: "kept" }, document: { documentId: "old" } },
    elements: {}, services: { setStatus: message => messages.push(message),
      logProcess(level, phase, message, details) { logs.push({ level, phase, details }); throw Error("logger offline"); } }
  });
  for (const compare of [false, true]) {
    const viewCandidate = compare ? { compare: { leftModule: { name: "valid" }, rightModule: { name: "top" } } }
      : { single: { module: { name: "top" } } };
    controller.handleLayoutFailure(failure, { viewCandidate, requestId: 9, onFailed: error => rejected.push(error),
      side: compare ? "right" : undefined, jobContext: { documentId: "candidate", jobId: "job", sourceRevision: 3 } });
    const { level, phase, details } = logs.at(-1);
    assert.deepEqual([level, phase, details.operation, details.code], ["error", "graph", "netlist.build-graph", MULTI_DRIVER_LIMIT_CODE]);
    assert.equal(details.documentId, "candidate");
    assert.equal(details.requestId, 9);
    assert.equal(details.jobId, "job");
    assert.equal(details.error, failure);
    assert.equal(details.error.stack, original.stack);
    assert.equal(details.view, compare ? "compare" : "single");
    assert.equal(details.side, compare ? "right" : undefined);
    assert.match(messages.at(-1), /Check pin directions/);
  }
  controller.handleLayoutFailure(failure, { signal: AbortSignal.abort() });
  assert.equal(logs.length, 2);
  assert.deepEqual(rejected, [failure, failure]);
});
