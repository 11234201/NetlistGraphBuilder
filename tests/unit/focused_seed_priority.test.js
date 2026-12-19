import assert from "node:assert/strict";
import test from "node:test";
import { buildWorkspaceGraph, selectWorkspaceGraphView } from "../../src/app/graphWorkspace.js";
import { projectNavigation, resolveNavigationImport, snapshotNavigationImport } from "../../src/app/view_navigation_import.js";
import { createCellRecognitionReporter } from "../../src/app/cell_recognition_log.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { DEFAULT_FOCUSED_VIEW_POLICY } from "../../src/foundation/view_policy.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const policy = { ...DEFAULT_FOCUSED_VIEW_POLICY, viewMode: "focused", faninDepth: 0, fanoutDepth: 1 };
const roots = { rootNodeIds: ["net:clk", "cell:zz"], activeRootNodeId: "cell:zz" };

function fanout(count, alias = false) {
  const moduleLibrary = parseVerilog(`
    module top(input clk,en);
      ${alias ? "wire clk2; assign clk2=clk;" : ""}
      ${Array.from({ length: count }, (_, i) => `tap a${i}(.io(${alias ? "clk2" : "clk"}));`).join("\n")}
      tap zz(.io(en));
    endmodule
    module tap(input io); endmodule`).modules;
  return buildWorkspaceGraph(moduleLibrary[0], { moduleLibrary });
}

test("Focused retains the active cell and actual driver at the default visible-node limit", () => {
  for (const count of [510, 511, 512, 513]) {
    const graph = fanout(count);
    const before = structuredClone(graph);
    let first;
    for (const input of [graph, { ...graph, nodes: graph.nodes.toReversed(), edges: graph.edges.toReversed() }]) {
      const result = selectWorkspaceGraphView(input, { ...policy, ...roots });
      const actual = result.nodes.filter(n => !n.boundaryDirection);
      assert.equal(actual.length, policy.maximumVisibleNodes);
      assert.equal(actual.find(n => n.isActiveFocusedRoot)?.id, "cell:zz");
      assert.ok(actual.some(n => n.id === "input:clk" && n.isFocusedNetEndpoint));
      assert.equal(result.edges.filter(e => e.source === "input:clk" && !e.focusBoundaryDirection).length, 510);
      assert.equal(result.view.hiddenEndpointCount ?? 0, count - 510);
      assert.equal(result.nodes.find(n => n.kind === "focus-output")?.hiddenEndpointCount ?? 0, count - 510);
      const ids = actual.map(n => n.id).sort();
      if (first) assert.deepEqual(ids, first);
      first = ids;
    }
    assert.deepEqual(graph, before);
  }
});

test("Focused reserves real connections for each net before extra loads and keeps driver ambiguity", () => {
  const nodes = ["a", "b", "c", "d", "e", "z1", "z2", "z3", "zz"].map(id => ({ id, kind: "cell" }));
  const edges = ["a","b","c","d"].flatMap(target => ["z1","z2"].map(source =>
    ({ id: source + target, net: "big", source, target })));
  edges.push({ id: "z3e", net: "small", source: "z3", target: "e" });
  for (const reverse of [false, true]) {
    const graph = { nodes, edges: reverse ? edges.toReversed() : edges };
    const options = { ...policy, rootNodeIds: reverse ? ["net:small", "net:big", "zz"] : ["zz", "net:big", "net:small"],
      activeRootNodeId: "zz", maximumVisibleNodes: 6 };
    const result = selectWorkspaceGraphView(graph, options);
    assert.deepEqual(result.nodes.filter(n => !n.boundaryDirection).map(n => n.id), ["a", "e", "z1", "z2", "z3", "zz"]);
    assert.deepEqual(result.edges.filter(e => !e.focusBoundaryDirection).map(e => e.id).sort(), ["z1a", "z2a", "z3e"]);
    const big = result.view.netRootDiagnostics.find(entry => entry.net === "big");
    assert.equal(big.driverCount, 2);
    assert.deepEqual(big.diagnostics, ["multiple-drivers"]);
    assert.equal(result.view.hiddenEndpointCount, 3);
    const tight = selectWorkspaceGraphView(graph, { ...options, activeRootNodeId: "net:small", maximumVisibleNodes: 3 });
    assert.ok(tight.edges.some(e => e.id === "z3e"));
    assert.ok(tight.nodes.some(n => n.id === "zz"));
  }
});

test("Focused reserves each requested bus before spending the budget on its expanded bits", () => {
  const taps = Array.from({ length: 256 }, (_, i) => `tap ca${i}(.io(a[${i}]));`);
  taps.push("tap cz0(.io(z[0]));", "tap cz1(.io(z[1]));", "tap cz2(.io(z[2]));");
  let expected;
  for (const reverse of [false, true]) {
    const statements = reverse ? taps.toReversed() : taps;
    const moduleLibrary = parseVerilog(`module top(input [255:0] a, input [2:0] z);
      ${statements.join("\n")} endmodule module tap(input io); endmodule`).modules;
    const full = buildWorkspaceGraph(moduleLibrary[0], { moduleLibrary });
    const graph = reverse ? { ...full, nodes: full.nodes.toReversed(), edges: full.edges.toReversed() } : full;
    const before = structuredClone(graph);
    for (const [active, bit] of [["net:z", "z[0]"], ["net:z[2:1]", "z[1]"]]) {
      const options = { ...policy, rootNodeIds: reverse ? [active, "net:a"] : ["net:a", active], activeRootNodeId: active };
      const real = result => result.edges.filter(edge => !edge.focusBoundaryDirection).map(edge => edge.net).sort();
      const limited = selectWorkspaceGraphView(graph, options);
      const visible = real(limited);
      assert.equal(visible.length, 256);
      assert.deepEqual(visible.filter(net => net.startsWith("z")), [bit]);
      assert.equal(limited.view.omittedNetEndpoints, active === "net:z" ? 6 : 4);
      const aBits = visible.filter(net => net.startsWith("a"));
      expected ??= aBits;
      assert.deepEqual(aBits, expected);
      const tight = selectWorkspaceGraphView(graph, { ...options, maximumVisibleNodes: 2 });
      assert.deepEqual(real(tight), [bit]);
      const spare = selectWorkspaceGraphView(graph, { ...options, maximumVisibleNodes: 600 });
      assert.equal(real(spare).length, active === "net:z" ? 259 : 258);
      assert.deepEqual(spare, selectWorkspaceGraphView(graph, { ...options, activeRootNodeId: "net:a", maximumVisibleNodes: 600 }));
    }
    assert.deepEqual(graph, before);
  }
});

test("an old assign ID and active cell still resolve through a folded high-fanout alias", () => {
  const graph = fanout(12, true);
  const snapshot = snapshotNavigationImport({
    focusedRootNodeIds: [graph.aliases[0].nodeId, "cell:zz"], activeFocusedRootNodeId: "cell:zz"
  });
  const imported = resolveNavigationImport(snapshot, { documentId: "old", unitId: "top" }, graph);
  const { focusedRootNodeIds, activeFocusedRootNodeId } = projectNavigation(imported, graph);
  assert.deepEqual(focusedRootNodeIds, ["net:clk2", "cell:zz"]);
  const result = selectWorkspaceGraphView(graph, { ...policy, rootNodeIds: focusedRootNodeIds,
    activeRootNodeId: activeFocusedRootNodeId, maximumVisibleNodes: 5, faninDepth: 1 });
  assert.equal(result.nodes.find(n => n.isActiveFocusedRoot)?.id, "cell:zz");
  assert.ok(result.nodes.some(n => n.id === "input:clk"));
  assert.ok(result.nodes.some(n => n.kind === "focus-input" && n.ref.name === "en"));
});

test("an active net endpoint has priority and a dangling branch cannot claim an absent driver", () => {
  const graph = fanout(12);
  const dangling = { id: "stale", net: "clk", source: "absent", target: "cell:a1" };
  const result = selectWorkspaceGraphView({ ...graph, edges: [dangling, ...graph.edges] }, {
    ...policy, rootNodeIds: ["net:clk"], activeRootNodeId: "cell:a9", maximumVisibleNodes: 3
  });
  assert.equal(result.nodes.find(n => n.isActiveFocusedRoot)?.id, "cell:a9");
  assert.ok(result.nodes.some(n => n.id === "input:clk"));
  assert.equal(result.view.netRootDiagnostics[0].driverCount, 1);
  assert.equal(result.nodes.filter(n => !n.boundaryDirection).length, 3);
});

test("the active folded source reserves the real edge even when only its alias survives", () => {
  const moduleLibrary = parseVerilog(`module top(input [1:0] a, input z);
    wire folded; assign folded = z;
    tap ca0(.io(a[0])); tap ca1(.io(a[1])); tap cz(.io(folded));
    endmodule module tap(input io); endmodule`).modules;
  const full = buildWorkspaceGraph(moduleLibrary[0], { moduleLibrary });
  assert.ok(!full.edges.some(edge => edge.net === "z"));
  for (const activeRootNodeId of ["net:z", "net:folded"]) {
    const focused = selectWorkspaceGraphView(full, { ...policy, maximumVisibleNodes: 2, activeRootNodeId,
      rootNodeIds: ["net:a", activeRootNodeId] });
    assert.deepEqual(focused.edges.filter(e => !e.focusBoundaryDirection).map(e => e.net), ["folded"]);
  }
});

test("Focused reports omitted net endpoints once per committed scope and resets on recovery", () => {
  const graph = fanout(12);
  const displayGraph = selectWorkspaceGraphView(graph, { ...policy, ...roots, maximumVisibleNodes: 5 });
  const report = createCellRecognitionReporter(), log = createProcessLog();
  const write = (level, phase, message, details) => log.append({ level, phase, message, details });
  const context = { displayGraph, requestId: 7, document: { documentId: "top-doc", sourceRevision: 4 } };
  report(write, graph, context);
  report(write, graph, { ...context, requestId: 8 });
  const row = JSON.parse(log.toJsonLines());
  assert.equal(row.level, "warning");
  assert.equal(row.details.operation, "netlist.focused");
  assert.equal(row.details.code, "netlist.focused.seed-budget");
  assert.equal(row.details.documentId, "top-doc");
  assert.equal(row.details.requestId, 7);
  assert.equal(row.details.diagnostics[0].omittedNetEndpoints, 9);
  for (const side of ["left", "right"]) report(write, graph, { ...context, side });
  report(write, graph, { ...context, displayGraph: graph });
  report(write, graph, context);
  assert.deepEqual(log.entries().map(row => row.details.side), [null, "left", "right", null]);
  assert.doesNotThrow(() => report(() => { throw Error("log unavailable"); }, graph,
    { ...context, document: { documentId: "new-doc" } }));
});
