import test from "node:test";
import assert from "node:assert/strict";
import { projectProviderTiming } from "../../src/domains/netlist/provider_timing_projection.js";
import { timingOverlayToDataset } from "../../src/domains/netlist/provider_timing_adapter.js";
import { deriveTimingDataset } from "../../src/timing/timing_freshness.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";

const current = sourceRevision => ({ designId: "chip", sourceRevision });
function dataset(revision = 1, slack = -0.12) {
  return timingOverlayToDataset({ designId: "chip", sourceRevision: revision, moduleName: "top", rootModuleName: "top", occurrencePath: [],
    staRunId: "sta-" + revision, corner: "slow", mode: "functional", unit: "ns", paths: [], records: [
      { objectRef: { canonicalId: "y", displayName: "Output y", escaped: false, kind: "net", moduleName: "top", occurrencePath: [], signalSpan: null }, slack }
    ] });
}
function fixture() {
  const design = parseVerilog("module top(input a,output y); BUF_X1 u(.A(a),.Z(y)); endmodule");
  const module = { ...design.modules[0], providerBinding: current(1) };
  const full = buildWorkspaceGraph(module, { moduleLibrary: design.modules, timing: dataset() });
  const fullGraph = { ...full, nodes: full.nodes.map((node, index) => ({ ...node, x: index * 90, y: 30, width: 40, height: 50 })),
    edges: full.edges.map(edge => ({ ...edge, sections: [{ startPoint: { x: 10, y: 20 }, endPoint: { x: 90, y: 20 }, bendPoints: [] }] })) };
  const autoGraph = { ...fullGraph, nodes: fullGraph.nodes.map(node => ({ ...node, x: node.x + 5 })) };
  const graph = { ...autoGraph, view: { mode: "focused" }, nodes: autoGraph.nodes.filter(node => node.kind === "cell") };
  return { design, fullGraph, autoGraph, graph };
}
const geometry = graph => ({ edges: graph.edges, nodes: graph.nodes.map(({ id, x, y, width, height }) => ({ id, x, y, width, height })) });

test("stale timing clears node evidence, summary and net inspection metrics on every positioned graph without changing geometry/source", () => {
  const workspace = fixture(), source = JSON.stringify(workspace), timing = dataset();
  assert.equal(workspace.fullGraph.netTiming.y.slack, -0.12);
  assert.ok(workspace.graph.nodes[0].timing);
  const projected = projectProviderTiming(workspace, deriveTimingDataset(timing, current(2)), { current: current(1) });
  for (const field of ["fullGraph", "autoGraph", "graph"]) {
    assert.deepEqual(geometry(projected[field]), geometry(workspace[field]));
    assert.equal(projected[field].edges, workspace[field].edges);
    assert.equal(projected[field].netTiming, undefined); assert.equal(projected[field].timingSummary, undefined);
    assert.ok(projected[field].nodes.every(node => !node.timing && !node.timingMatchEvidence));
  }
  assert.equal(projected.timing.freshness.status, "stale"); assert.equal(projected.timing.records.length, 0);
  assert.equal(projected.timing.sourceTiming.records[0].slack, -0.12);
  assert.equal(JSON.stringify(workspace), source);
});

test("fresh recovery replaces all net metrics and node badges through shared annotation while retaining route arrays", () => {
  const workspace = fixture(), input = dataset(2, 0.04), source = JSON.stringify([workspace, input]);
  const projected = projectProviderTiming(workspace, input, { current: current(2) });
  for (const field of ["fullGraph", "autoGraph", "graph"]) {
    assert.equal(projected[field].netTiming.y.slack, 0.04);
    assert.equal(projected[field].nodes.find(node => node.kind === "cell").timing.worstSlack, 0.04);
    assert.equal(projected[field].edges, workspace[field].edges);
    assert.deepEqual(geometry(projected[field]), geometry(workspace[field]));
  }
  assert.equal(projected.timing.freshness.status, "fresh"); assert.equal(JSON.stringify([workspace, input]), source);
});

test("missing timing and wrong design/revision/root contexts remove old effective metrics rather than retaining stale annotations", () => {
  for (const [timing, options] of [[null, { current: current(1) }], [dataset(), { current: current(2) }],
    [dataset(), { current: { designId: "another", sourceRevision: 1 } }],
    [dataset(), { current: current(1), occurrenceRootModuleName: "second" }]]) {
    const workspace = fixture(), projected = projectProviderTiming(workspace, timing, options);
    assert.ok(projected.graph.nodes.every(node => !node.timing)); assert.equal(projected.graph.netTiming, undefined);
    if (timing) assert.equal(projected.timing.records.length, 0);
  }
});
