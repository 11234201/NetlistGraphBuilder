import test from "node:test";
import assert from "node:assert/strict";
import { timingOverlayToDataset } from "../../src/domains/netlist/provider_timing_adapter.js";
import { deriveTimingDataset } from "../../src/timing/timing_freshness.js";
import { crossHierarchyEndpointKey } from "../../src/contracts/show_path.js";
import { crossHierarchyEndpointKey as legacyCodec, createCrossHierarchyEndpointPicker, readCrossHierarchyPathQuery } from "../../src/app/cross_hierarchy_path_workspace.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { queryCrossHierarchyPath } from "../../src/domains/netlist/cross_hierarchy_path.js";

const identity = (canonicalId, escaped = false) => ({ canonicalId, displayName: escaped ? "\\" + canonicalId : canonicalId, escaped });
const ref = (canonicalId, kind = "port", options = {}) => ({ ...identity(canonicalId), kind, moduleName: "top", occurrencePath: [], signalSpan: null, ...options });
function overlay() {
  return { designId: "chip", sourceRevision: 10, moduleName: "top", occurrencePath: [], staRunId: "sta-10", corner: "slow", mode: "functional", unit: "ps",
    records: [{ objectRef: ref("a"), arrival: 20, required: 100 },
      { objectRef: ref("u", "pin", { terminalId: "Z" }), slack: -120, slew: 30, capacitance: 1e-15 }],
    paths: [{ ...identity("p1"), start: ref("a"), end: ref("y"), slack: -120,
      points: [{ objectRef: ref("u", "pin", { terminalId: "Z" }), slack: -120 }] }] };
}
const current = revision => ({ designId: "chip", sourceRevision: revision });
const sourceModule = module => ({ ...module, providerBinding: current(10) });
const design = () => {
  const parsed = parseVerilog("module top(input a,output y); BUF_X1 u(.A(a),.Z(y)); endmodule");
  return { ...parsed, modules: parsed.modules.map(sourceModule) };
};

test("Provider timing conversion creates ordinary TimingDataset records/paths directly and preserves input and ObjectRefs", () => {
  const value = overlay(), before = JSON.stringify(value);
  const dataset = timingOverlayToDataset(value, { current: current(10) });
  assert.equal(dataset.kind, "timing-dataset"); assert.equal(dataset.format, "provider");
  assert.equal(dataset.unit, "ns"); assert.equal(dataset.providerBinding.unit, "ps");
  assert.equal(dataset.records[0].at, 0.02); assert.equal(dataset.records[0].rt, 0.1);
  assert.equal(dataset.records[0].slack, 0.08); assert.equal(dataset.records[0].slackDerived, true);
  assert.equal(dataset.records[1].slack, -0.12); assert.equal(dataset.records[1].slew, 0.03);
  assert.equal(dataset.records[1].capacitance, 1e-15);
  assert.deepEqual(dataset.records[1].objectRef, value.records[1].objectRef);
  assert.equal(dataset.paths[0].slack, -0.12);
  assert.equal(dataset.recordCount, 3); assert.equal(dataset.pathCount, 1);
  assert.equal(dataset.scopes.top.length, 3);
  assert.ok(Object.isFrozen(dataset.records[1].objectRef));
  assert.equal(JSON.stringify(value), before); assert.equal(Object.isFrozen(value), false);
});

test("fresh Provider timing uses the real shared annotation boundary, stale data removes metrics from a newly derived graph and fresh overlay recovers", () => {
  const model = design(), module = model.modules[0];
  const dataset = timingOverlayToDataset(overlay(), { current: current(10) });
  const project = (timing, sourceRevision = 10) => buildWorkspaceGraph({ ...module, providerBinding: current(sourceRevision) },
    { moduleLibrary: model.modules, timing });
  const fresh = project(dataset), cell = graph => graph.nodes.find(node => node.ref?.instance === "u");
  assert.equal(cell(fresh).timing.worstSlack, -0.12);
  assert.ok(cell(fresh).timing.badges.length > 0);
  const stale = deriveTimingDataset(dataset, current(11));
  assert.equal(cell(project(stale)).timing, undefined);
  assert.equal(stale.paths.length, 0);
  const next = { ...overlay(), sourceRevision: 11, staRunId: "sta-11" };
  assert.equal(cell(project(timingOverlayToDataset(next, { current: current(11) }), 11)).timing.worstSlack, -0.12);
  assert.equal(cell(fresh).timing.worstSlack, -0.12, "the former source graph remains unchanged");
});

test("codec extraction preserves all existing six-slot bytes and app reexports the same shared function", () => {
  const value = { unitId: "leaf", occurrencePath: ["u/left", "u[0]"], kind: "cell", localId: "a/b", terminalId: "Y" };
  assert.equal(legacyCodec, crossHierarchyEndpointKey);
  assert.equal(crossHierarchyEndpointKey(value), '["hierarchy-endpoint","leaf",["u/left","u[0]"],"cell","a/b","Y"]');
  assert.equal(crossHierarchyEndpointKey({ unitId: "top", kind: "port", localId: "a" }), '["hierarchy-endpoint","top",[],"port","a",null]');
  assert.throws(() => crossHierarchyEndpointKey(value, { signalId: "a/b", left: 1, right: 0 }), { code: "show-path.invalid-endpoint" });
});

test("Provider paths open through the real picker, query decoder and cross-hierarchy traversal", async () => {
  const model = design(), full = buildWorkspaceGraph(model.modules[0]), dataset = timingOverlayToDataset(overlay());
  const path = dataset.paths[0], picker = createCrossHierarchyEndpointPicker(model, "doc", "top");
  assert.equal(picker.resolve(path.starts[0]), path.starts[0]);
  assert.equal(picker.resolve(path.through[0]), path.through[0]);
  const query = readCrossHierarchyPathQuery(full, path, { documentId: "doc", unitId: "top" });
  const result = await queryCrossHierarchyPath(model, query);
  assert.equal(result.path.status, "complete");
  assert.equal(result.visibleGraph.nodes.filter(node => node.kind === "cell").length, 1);
});

test("exact escaped occurrence keys and multi-bit net ranges resolve without display-name parsing", async () => {
  const model = parseVerilog("module leaf(input [1:0] A,output [1:0] Y);BUF_X1 hi(.A(A[1]),.Z(Y[1]));BUF_X1 lo(.A(A[0]),.Z(Y[0]));endmodule " +
    "module top(input [1:0] a,output [1:0] y); leaf \\u/a (.A({a[1],a[0]}),.Y({y[1],y[0]})); endmodule");
  const module = model.modules.find(module => module.name === "top"), full = buildWorkspaceGraph(module, { moduleLibrary: model.modules });
  const picker = createCrossHierarchyEndpointPicker(model, "doc", "top");
  const pin = crossHierarchyEndpointKey({ unitId: "top", occurrencePath: [], kind: "cell", localId: "u/a", terminalId: "Y" });
  assert.equal(picker.resolve(pin), pin); assert.equal(picker.label(pin), "top/u/a/Y");
  const range = (name, left, right) => crossHierarchyEndpointKey({ unitId: "top", kind: "net", localId: name }, { signalId: name, left, right });
  const start = range("a", 1, 1), end = range("y", 1, 1);
  assert.deepEqual(JSON.parse(start).at(6), [1, 1]);
  assert.equal(picker.resolve(start), start);
  const path = { starts: [start], ends: [end], through: [], rootModuleName: "top" };
  const query = readCrossHierarchyPathQuery(full, path, { documentId: "doc", unitId: "top" });
  assert.deepEqual(query.starts[0].signalSpan, { signalId: "a", left: 1, right: 1 });
  assert.equal((await queryCrossHierarchyPath(model, query)).path.status, "complete");
});

test("canonical escaped scalar port names stay independent of vector slice syntax", () => {
  const value = overlay(); value.records = [{ objectRef: ref("reg[3:0]", "port", { escaped: true, displayName: "arbitrary display" }), slack: -1 }]; value.paths = [];
  const dataset = timingOverlayToDataset(value);
  assert.equal(dataset.records[0].point, "\\reg[3:0]");
  assert.equal(dataset.records[0].objectRef.canonicalId, "reg[3:0]");
  const model = parseVerilog("module top(input \\reg[3:0] ,output y);BUF_X1 u(.A(\\reg[3:0] ),.Y(y));endmodule");
  const graph = buildWorkspaceGraph(sourceModule(model.modules[0]), { timing: dataset });
  assert.equal(graph.nodes.find(node => node.kind === "input").timing.slack, -0.001);
});

test("wrong design or occurrence context cannot annotate another current workspace", () => {
  const dataset = timingOverlayToDataset(overlay(), { current: { designId: "other", sourceRevision: 10 } });
  assert.equal(dataset.freshness.status, "mismatched"); assert.equal(dataset.recordCount, 0);
  const differentOccurrence = timingOverlayToDataset(overlay(), { current: current(10), expected: { occurrencePath: ["other"] } });
  assert.equal(differentOccurrence.freshness.status, "mismatched");
  assert.equal(differentOccurrence.paths.length, 0);
});

test("all Provider time units convert to existing nanosecond timing without altering capacitance", () => {
  for (const [unit, factor] of [["s", 1e9], ["ns", 1], ["ps", 1e-3], ["fs", 1e-6]]) {
    const value = overlay(); value.unit = unit;
    const dataset = timingOverlayToDataset(value);
    assert.equal(dataset.records[1].slack, -120 * factor);
    assert.equal(dataset.records[1].capacitance, 1e-15);
  }
  const huge = overlay(); huge.unit = "s"; huge.records[0].arrival = Number.MAX_VALUE;
  assert.throws(() => timingOverlayToDataset(huge), error => error.code === "provider.invalid-dto" && error.path === "$.result.records[0].arrival");
});

test("unsupported interval targets and other occurrences remain explicit partial data instead of misannotating a whole port or another instance", () => {
  const value = overlay(); value.paths = [];
  value.records = [{ objectRef: ref("a", "port", { signalSpan: { signalId: "a", left: 0, right: 0 } }), slack: -1 },
    { objectRef: ref("u", "pin", { terminalId: "Y", occurrencePath: ["other"] }), slack: -2 }];
  const dataset = timingOverlayToDataset(value);
  assert.equal(dataset.recordCount, 0); assert.equal(dataset.unappliedRecords.length, 2);
  assert.deepEqual(dataset.diagnostics.map(item => item.code), ["timing.provider-target-unsupported", "timing.provider-scope-unprojected"]);
  assert.equal(dataset.unappliedRecords[0].objectRef.signalSpan.left, 0);
});

test("ambiguous pin identities, invalid DTOs and unbound occurrence roots fail precisely; no overlay remains normal", () => {
  assert.equal(timingOverlayToDataset(null), null);
  const badPin = overlay(); delete badPin.records[1].objectRef.terminalId;
  assert.throws(() => timingOverlayToDataset(badPin), error => error.code === "provider.invalid-dto" && error.path === "$.result.records[1].objectRef.terminalId");
  const occurrence = overlay(); occurrence.occurrencePath = ["child"];
  assert.throws(() => timingOverlayToDataset(occurrence), error => error.path === "$.rootModuleName");
  assert.throws(() => timingOverlayToDataset({ ...overlay(), sourceRevision: 0 }), error => error.path === "$.result.sourceRevision");
  assert.throws(() => timingOverlayToDataset(overlay(), { rootModuleName: 123 }), error => error.path === "$.rootModuleName");
  const repeated = overlay(); repeated.paths.push(repeated.paths[0]);
  assert.throws(() => timingOverlayToDataset(repeated), error => error.path === "$.result.paths[1].canonicalId");
  const wrongNet = overlay(); wrongNet.paths[0].start = ref("a", "net", { signalSpan: { signalId: "another", left: 0, right: 0 } });
  assert.throws(() => timingOverlayToDataset(wrongNet), error => error.path === "$.result.paths[0].start.signalSpan.signalId");
});

test("literal slash content in a formal pin stays separate from the instance/pin separator", () => {
  const value = overlay(); value.paths = []; value.records = [{ objectRef: ref("u", "pin", { terminalId: "A/B" }), slack: -1 }];
  const dataset = timingOverlayToDataset(value);
  assert.equal(dataset.records[0].point, "u/A\\/B");
  assert.equal(dataset.records[0].objectRef.terminalId, "A/B");
});
