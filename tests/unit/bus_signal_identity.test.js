import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { projectForeignTerminalJoins, projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { queryNetlistView } from "../../src/domains/netlist/netlist_view_query.js";
import { inspectNetAttributes } from "../../src/analysis/inspection_attributes.js";
import { createSessionSnapshot } from "../../src/app/sessionState.js";
import { createWorkspaceComputeRuntime } from "../../src/domains/netlist/workspace_compute_runtime.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { encodeSessionSnapshot, decodeSessionSnapshot } from "../../src/persistence/session_codec.js";
import { renderSvgScene } from "../../src/render/svg_scene_renderer.js";
import { createModuleWorker } from "../helpers/module_worker.js";

function fixture(key) {
  return readFileSync(new URL(`../fixtures/multibit/identity_${key}.v`, import.meta.url), "utf8");
}

function project(text, connectionMode = "bus", showAliases = false) {
  const moduleLibrary = parseVerilog(text).modules;
  const full = buildWorkspaceGraph(moduleLibrary.at(-1), { moduleLibrary, connectionMode, showAliases });
  const visible = queryNetlistView(full, { mode: "whole" }, { useFanoutHubs: false }).visibleGraph;
  const display = projectForeignTerminalJoins(connectionMode === "bus" ? projectNetlistBuses(visible, full) : visible, full);
  return { full, display };
}

function aliasPairs(graph) {
  return graph.signalConnections.aliases.map(({ lhs, rhs }) => [lhs, rhs]);
}

const span = (signalId, left, right) => ({ signalId, left, right });
function expressionResult(full) {
  const ops = full.nodes.filter(n => n.operatorInfo?.origin === "expression");
  assert.equal(ops.length, 1);
  const drivers = full.signalConnections.drivers.filter(d => d.endpoint.nodeId === ops[0].id && d.endpoint.rawPin === "Y");
  assert.ok(drivers.length);
  assert.equal(new Set(drivers.map(d => d.signalId)).size, 1);
  return drivers[0].signalId;
}

test("A: keep assignment positions, unused lanes and the selected branch's attribute interval separate", () => {
  for (const mode of ["bus", "bits"]) {
    for (const visible of [false, true]) {
      const { full } = project(fixture("a"), mode, visible);
      const root = expressionResult(full);
      assert.deepEqual(new Set(aliasPairs(full)), new Set([
        [span("y", 7, 4), span("sum", 3, 0)],
        [span("y", 3, 0), span("c", 3, 0)],
        [span("sum", 7, 0), span(root, 7, 0)]
      ]));
    }
  }
  const { full, display } = project(fixture("a"));
  const split = display.nodes.find(n => n.gateKind === "split");
  const join = display.nodes.find(n => n.gateKind === "join");
  const edge = display.edges.find(e => e.source === split.id && e.target === join.id);
  assert.deepEqual([edge.sourceSequencePosition, edge.targetSequencePosition, edge.busWidth], [4, 0, 4]);
  assert.deepEqual(split.busAdapter.taps.filter(t => t.status === "unused").map(t => t.rangeLabel), ["[7]", "[6]", "[5]", "[4]"]);
  assert.deepEqual(display.edges.find(e => e.source === join.id).logicalSignalRange, span("y", 7, 0));
  const values = inspectNetAttributes(full, "y[7:4]").attributes.map(a => a.value);
  assert.deepEqual(values.sort(), ["real_sum", "real_y"]);
});

test("B: the low four result bits are the independent reference for both LHS spellings", () => {
  for (const key of ["b", "b_explicit"]) {
    const { full, display } = project(fixture(key));
    assert.deepEqual(aliasPairs(full), [[span("y", 3, 0), span(expressionResult(full), 3, 0)]]);
    const split = display.nodes.find(n => n.gateKind === "split");
    const used = split.busAdapter.taps.filter(t => t.net);
    assert.deepEqual(used.map(t => [t.rangeLabel, t.sourceSequencePosition]), [["[3:0]", 4]]);
  }
});

test("C: z annotations stay isolated from both spellings of y in both modes", () => {
  for (const [key, mode] of [["c_explicit", "bus"], ["c", "bits"], ["c", "bus"], ["c_explicit", "bits"]]) {
    const { full } = project(fixture(key), mode);
    assert.deepEqual(inspectNetAttributes(full, "z").attributes.map(a => a.value).sort(), ["B", "Z"]);
  }
});

test("D: one named result feeds two independent output aliases", () => {
  const { full, display } = project(fixture("d"));
  const root = expressionResult(full);
  const pairs = aliasPairs(full);
  assert.deepEqual(new Set(pairs), new Set([
    [span("sum", 7, 0), span(root, 7, 0)],
    [span("y", 7, 0), span("sum", 7, 0)],
    [span("z", 7, 0), span("sum", 7, 0)]
  ]));
  const branches = display.edges.filter(e => e.net === "y" || e.net === "z");
  assert.equal(branches.length, 2);
  assert.deepEqual(branches.map(e => e.net).sort(), ["y", "z"]);
  assert.equal(branches[0].source, branches[1].source);
  assert.notEqual(branches[0].target, branches[1].target);
});

test("A: session and Worker transfer keep both adapter hits and the full result driver", async t => {
  const text = fixture("a");
  const moduleLibrary = parseVerilog(text).modules;
  const before = structuredClone(moduleLibrary);
  const session = decodeSessionSnapshot(encodeSessionSnapshot(createSessionSnapshot({
    currentSource: text, currentSourceLabel: "identity_a.v", currentModule: moduleLibrary[0],
    viewMode: "whole", presentationPolicy: { connectionMode: "bus" }
  })));
  const entry = new URL("../../src/app/workspace_compute_controller.js", import.meta.url);
  const compute = createWorkspaceComputeRuntime(() => createModuleWorker(entry, []));
  t.after(() => compute.dispose());
  const { graph, fullGraph, scene } = await compute.build({
    module: moduleLibrary[0], moduleLibrary, layoutProvider: getLayoutProvider(),
    viewMode: session.viewMode, presentationPolicy: session.presentationPolicy,
    artifactIdentity: { documentId: "identity", sourceRevision: 1, unitId: "t", sessionId: "single" }
  });
  const svg = renderSvgScene(scene);
  const adapters = graph.nodes.filter(node => node.busAdapter);
  assert.deepEqual(adapters.map(n => n.gateKind).sort(), ["join", "split"]);
  for (const adapter of adapters) {
    const trunk = graph.edges.find(e => e.busAdapterNodeId === adapter.id);
    assert.equal(trunk.busWidth, 8);
    assert.ok(svg.includes(`data-net="${trunk.net.replaceAll('"', "&quot;")}"`));
  }
  const root = expressionResult(fullGraph);
  assert.deepEqual(aliasPairs(fullGraph).find(([lhs]) => lhs.signalId === "sum"),
    [span("sum", 7, 0), span(root, 7, 0)]);
  assert.deepEqual(moduleLibrary, before);
});
