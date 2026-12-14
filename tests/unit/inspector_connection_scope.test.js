import test from "node:test";
import assert from "node:assert/strict";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { AnchorLayeredLayoutProvider } from "../../src/layout/anchor_layout_provider.js";
import { buildModuleConnectivityTemplates } from "../../src/domains/netlist/hierarchy_connectivity.js";
import { createInspectorConnectionScope, inspectorOrigin } from "../../src/app/inspector_connection_scope.js";
import { prepareComparePinHierarchy } from "../../src/app/compare_pin_hierarchy.js";
import { buildWorkerCompareSide } from "../../src/app/compareWorkspace.js";

const design = parseVerilog("module top(input b, output y); child inst(.a(b),.y(y)); endmodule " +
  "module child(input a, output y); BUF g(.A(a),.Y(y)); endmodule");
const target = { kind: "net", name: "b", moduleName: "top", rootModuleName: "top", occurrencePath: [] };
const source = { document: { documentId: "doc", sourceRevision: 7 },
  scope: { moduleName: "child", rootModuleName: "top", occurrencePath: ["inst"] } };
function fixture(openTarget) {
  const graph = {}, logs = [], status = [];
  const scope = createInspectorConnectionScope({ readSource: () => source, readGraph: () => graph, openTarget,
    readParentTemplates: () => buildModuleConnectivityTemplates(design),
    logProcess: (...args) => logs.push(args[3]), setStatus: message => status.push(message) });
  const button = (origin = inspectorOrigin("right", source)) => ({
    closest: () => ({ parentElement: { querySelector: () => ({ dataset: { inspectionOrigin: origin } }) } })
  });
  return { scope, graph, logs, status, button };
}

test("Inspector accepts only the captured document, side and parent occurrence before name lookup", () => {
  const { scope, logs, button } = fixture();
  assert.equal(scope.accept(button(), "right", target), true);
  assert.equal(scope.accept(button(), "left", target), false);
  assert.equal(scope.accept(button(inspectorOrigin("right", { ...source, document: { ...source.document, sourceRevision: 6 } })),
    "right", target), false);
  for (const mismatch of [{ moduleName: "child" }, { occurrencePath: ["other"] }, { rootModuleName: "unrelated" }]) {
    assert.equal(scope.accept(button(), "right", { ...target, ...mismatch }), false);
  }
  const error = new SyntaxError("broken occurrence");
  assert.equal(scope.accept(button(), "right", { ...target, occurrencePath: null }, error), false);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].error, error);
  assert.equal(logs[0].documentRevision, 7);
});

test("Superseded and cancelled Compare navigation retain the view without a failure report", async () => {
  let rejectOld;
  const { scope, logs, graph, status } = fixture(() => new Promise((_, reject) => { rejectOld = reject; }));
  const first = scope.compare(target, "right");
  const failOld = rejectOld;
  const second = scope.compare(target, "right");
  failOld(new Error("superseded"));
  rejectOld(Object.assign(new Error("aborted"), { name: "AbortError" }));
  assert.deepEqual(await Promise.all([first, second]), [false, false]);
  assert.deepEqual(logs, []);
  assert.deepEqual(status, []);
  graph.path = {};
  assert.equal(await scope.compare(target, "right"), false);
  assert.match(status[0], /source module/);
});

test("Compare resolves parent roots with the same asymmetric depth in a Worker and in-process", async () => {
  const module = design.modules[0], depths = { faninDepth: 0, fanoutDepth: 2, coneDepth: 1 };
  const options = { ...depths, occurrenceContexts: {}, showPath: {} };
  const step = prepareComparePinHierarchy({ side: "right", target, module }, options);
  const prepared = { fullGraphs: { right: {} }, workspaceInputs: {} };
  const compare = { fullGraphs: { left: {} } }, bridge = { readState: () => ({}) };
  step.prepare(prepared, compare, bridge);
  const compareQuery = { ...depths, ports: ["b", "y"], side: "right" };
  const worker = { fullGraphs: {}, workspaceInputs: {}, workerQueries: { right: compareQuery } };
  step.prepare(worker, compare, bridge);
  const workspace = await buildWorkerCompareSide({ module, moduleLibrary: design.modules, compareQuery,
    layoutProvider: new AnchorLayeredLayoutProvider() });
  assert.deepEqual(workspace.workspaceInput, prepared.workspaceInputs.right);
  assert.deepEqual(workspace.workspaceInput.focusedRootNodeIds, ["net:b"]);
  for (const key of Object.keys(depths)) assert.equal(workspace.workspaceInput[key], depths[key]);
});
