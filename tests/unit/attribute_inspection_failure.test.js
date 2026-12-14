import assert from "node:assert/strict";
import test from "node:test";
import { createInspectorController } from "../../src/app/inspector_controller.js";
import { inspectorFixture, projectedInspector } from "../helpers/inspector_fixture.js";
import { createAttributeInspectionLog, createInspectionDetailWarnings } from "../../src/app/attribute_inspection_log.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

function fixture(source = `module t(input a,output y);
  // net: y, type = attr, tag=original
  BUF u(.A(a),.Y(y));
endmodule`) {
  const [module] = parseVerilog(source).modules;
  const graph = buildWorkspaceGraph(module, { connectionMode: "bus", showAliases: false });
  const reports = [];
  const inspector = inspectorFixture(module, graph, {
    logAttributesFailure(details) { reports.push(details); throw new Error("unavailable sink"); } });
  return { ...inspector, reports };
}

test("attribute lookup failure replaces prior details, retains connections and reports once per graph, selection and side", () => {
  const { graph, details, controller, reports } = fixture();
  const attributes = graph.netAttributes;
  const original = new Error("attributes unavailable", { cause: new Error("source unavailable") });
  let fault = original;
  Object.defineProperty(graph, "netAttributes", { get() { if (fault) throw fault; return attributes; } });
  details.innerHTML = "previous selection";
  for (const side of ["left", "left", "right"]) {
    controller.renderNetSelection("y", side);
    assert.match(details.innerHTML, /Attributes unavailable/i);
    assert.match(details.innerHTML, /cell:u/);
    assert.doesNotMatch(details.innerHTML, /previous selection|No attributes on this object/);
  }
  assert.deepEqual(reports.map(item => item.side), ["left", "right"]);
  assert.equal(reports[0].operation, "netlist.inspector.attributes");
  assert.equal(reports[0].code, "netlist.attributes-unavailable");
  assert.equal(reports[0].error, original);
  assert.equal(reports[0].moduleName, "t");
  assert.equal(reports[0].netName, "y");
  controller.renderNetSelection("a", "left");
  assert.equal(reports.length, 3);
  fault = null;
  controller.renderNetSelection("y", "left");
  assert.match(details.innerHTML, /original/);
  fault = Object.assign(new Error("cancel"), { name: "AbortError" });
  controller.renderNetSelection("y", "left");
  assert.equal(reports.length, 3);
  fault = original;
  controller.renderNetSelection("y", "left");
  assert.equal(reports.length, 4);
});

test("cell annotation errors retain pin connections and are distinct from pin signal errors", () => {
  const { graph, controller, details, reports } = fixture();
  const node = graph.nodes.find(item => item.id === "cell:u");
  const error = new Error("instance attributes unavailable");
  Object.defineProperty(node.ref, "attributes", { get() { throw error; } });
  controller.renderSelection(node);
  controller.renderSelection(node);
  assert.match(details.innerHTML, /Attributes unavailable/i);
  assert.match(details.innerHTML, /data-selection-target-name="a"/);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].nodeId, "cell:u");
  assert.equal(reports[0].error, error);
});

test("Inspector warning history is bounded per graph and recovers independently of a failed sink", () => {
  const graph = {}, reports = [], error = new Error("unavailable");
  const warnings = createInspectionDetailWarnings(details => {
    reports.push(details);
    throw new Error("sink failure");
  });
  const warn = id => warnings.warn(graph, ["left", id], error, { id });
  for (let id = 0; id < 33; id++) warn(id);
  warn(32);
  warn(0);
  assert.equal(reports.length, 34);
  assert.equal(reports.at(-1).id, 0);
  warnings.recover(graph, ["left", 32]);
  warn(32);
  assert.equal(reports.length, 35);
  assert.equal(reports.at(-1).error, error);
});

test("direct edges report a bounded logical range and suppress errors from replaced workspaces", () => {
  const { graph, state, details, controller, reports } = fixture(`module t(input [7:0] a,b,output y);
    // net: a[4], type = attr, tag=foo
    assign y=a==b; endmodule`);
  const error = new Error("direct edge attribute failure");
  let replace = false;
  Object.defineProperty(graph, "netAttributes", { get() {
    if (replace) state.graph = state.fullGraph = {};
    throw error;
  } });
  controller.renderNetSelection("a");
  assert.deepEqual(reports[0].signalRange, { signalId: "a", left: 7, right: 0 });
  replace = true;
  details.innerHTML = "current";
  controller.renderNetSelection("b");
  assert.equal(details.innerHTML, "current");
  assert.equal(reports.length, 1);
});

test("a stale fanout inspection neither publishes attributes nor falls through to the source graph", () => {
  const { graph, state, details, controller, reports } = fixture();
  const hub = { id: "hub:a", kind: "hub", label: "a", ref: { name: "a" } };
  state.graph = { ...graph, nodes: [...graph.nodes, hub] };
  let queries = 0;
  Object.defineProperty(hub.ref, "attributes", { get() {
    queries++;
    state.graph = graph;
    throw new Error("expired display");
  } });
  details.innerHTML = "current";
  controller.renderSelection(hub);
  assert.equal(queries, 1);
  assert.equal(details.innerHTML, "current");
  assert.deepEqual(reports, []);
});

test("Join net annotations use the proved logical range even without operator nodes", () => {
  const { graph, controller, state, details, reports } = fixture(`module t(input [3:0] a,b,output [7:0] y);
    // net: y, type = attr, marker=joined_signal
    assign y={a,b}; endmodule`);
  const display = projectNetlistBuses(graph);
  state.graph = display;
  const trunk = display.edges.find(edge => edge.syntheticNet && edge.logicalSignalRange?.signalId === "y");
  assert.ok(trunk);
  assert.equal(graph.nodes.some(node => node.operatorInfo?.origin === "expression"), false);
  controller.renderNetSelection(trunk.net);
  assert.match(details.innerHTML, /joined_signal/);
  assert.match(details.innerHTML, /data-bus-mapping="join"/);
  const fault = new Error("broken range annotations");
  Object.defineProperty(graph, "netAttributes", { get() { throw fault; } });
  controller.renderNetSelection(trunk.net);
  assert.match(details.innerHTML, /Attributes unavailable/i);
  assert.match(details.innerHTML, /data-bus-mapping="join"/);
  assert.equal(reports[0].error, fault);
  assert.deepEqual(reports[0].signalRange, trunk.logicalSignalRange);
});

test("Compare Design reads the module for each side even when global names match", () => {
  const summary = { cells: 0, logicDepth: 0, maxFanout: 0, gateKinds: {} };
  const state = { design: { modules: [{ name: "t", displayName: "Global", attributes: [] }] },
    compare: { active: true, leftModuleName: "t", rightModuleName: "t", analysis: {
      left: summary, right: summary, delta: summary, unmatchedPorts: [], unmatchedNets: { left: [], right: [] }
    } } };
  const elements = { stats: {}, moduleAttributes: {} };
  const reports = [], fault = new Error("snapshot no longer current");
  let failRight = false;
  const controller = createInspectorController({ state, elements, services: {}, logAttributesFailure: details => reports.push(details),
    readCompareSource(side) {
      if (failRight && side === "right") throw fault;
      return { modules: [{ name: "t", displayName: side,
        attributes: [{ category: "tag", key: "rev", value: side === "left" ? 7 : 9 }] }] };
    } });
  controller.renderStats();
  assert.match(elements.moduleAttributes.innerHTML, /A · left.*?>7<.*?B · right.*?>9</s);
  assert.doesNotMatch(elements.moduleAttributes.innerHTML, /Global/);
  failRight = true;
  controller.renderStats();
  controller.renderStats();
  assert.match(elements.moduleAttributes.innerHTML, /A · left.*?>7<.*?B · t.*?Attributes unavailable/is);
  assert.doesNotMatch(elements.moduleAttributes.innerHTML, /Global|>9</);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].error, fault);
  assert.equal(reports[0].side, "right");
});

test("stale Provider attribute failures publish neither warnings nor detail changes", () => {
  const { graph, details } = fixture();
  const edge = { id: "flat-y", net: "flat-y", providerObjectRef: {
    kind: "net", canonicalId: "y", displayName: "Y", moduleName: "t", occurrencePath: ["u0"] } };
  const display = { view: { providerTrace: true }, edges: [edge] };
  const scope = { documentId: "source", sourceRevision: 7, unitId: "t", rootModuleName: "t" };
  const reports = [];
  const service = projectedInspector(display, scope, details, {
    snapshot: () => ({ graph, netName: "y", root: "t" }),
    beginAttributes: createAttributeInspectionLog(context => reports.push(context)),
    reportFailure(error, context) { reports.push({ sourceError: error, context }); } });
  const fault = new Error("lost source attributes");
  let expire = false;
  Object.defineProperty(graph, "netAttributes", { get() { if (expire) scope.sourceRevision++; throw fault; } });
  service.renderNet(edge.net, "right");
  service.renderNet(edge.net, "right");
  assert.match(details.innerHTML, /Attributes unavailable/i);
  assert.match(details.innerHTML, /cell:u/);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].error, fault);
  assert.equal(reports[0].documentRevision, 7);
  assert.equal(reports[0].operation, "netlist.inspector.attributes");
  assert.equal(reports[0].view, "compare");
  assert.equal(reports[0].sessionId, "compare:right");
  expire = true;
  details.innerHTML = "current";
  service.renderNet(edge.net, "left");
  assert.equal(details.innerHTML, "current");
  assert.equal(reports.length, 1);
});
