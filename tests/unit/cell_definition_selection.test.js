import assert from "node:assert/strict";
import test from "node:test";
import { createCellConfigController } from "../../src/app/cell_config_controller.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { createEmptyCellConfig } from "../../src/infer/cellConfig.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

function fixture(readCompareSource = () => ({ pinned: false }), primitiveType = "BUF") {
  const design = parseVerilog(`
    module child(input a, output y); INV v(.A(a),.Y(y)); endmodule
    module top(input a,b, output x,y,z);
      ${primitiveType} u(.A(a),.Y(x));
      child c(.a(b),.y(y));
      assign z=a+b;
    endmodule`);
  const graphFor = name => buildWorkspaceGraph(design.modules.find(module => module.name === name), {
    moduleLibrary: design.modules, connectionMode: "bus"
  });
  const top = graphFor("top"), child = graphFor("child");
  const primitive = top.nodes.find(node => node.id === "cell:u");
  const state = { design, cellConfig: createEmptyCellConfig(), selectedNodeId: primitive.id, fullGraph: top, graph: top,
    currentModule: design.modules.find(module => module.name === "top"),
    compare: { active: false, graphs: { left: top, right: child }, fullGraphs: { left: top, right: child } } };
  const elements = { editCellDefinitionButton: {}, exportCellConfigButton: {}, resetCellConfigButton: {},
    deleteCellDefinitionButton: {}, cellDefinitionBody: {},
    cellDefinitionDialog: { open: false, showModal() { this.open = true; }, close() { this.open = false; } } };
  const logs = [];
  const controller = createCellConfigController({ state, elements, readCompareSource,
    readCompareSelection() {
      const { selectedSide: side, selectedKind: kind, selectedName: name, fullGraphs } = state.compare;
      return side && { side, kind, name, graph: fullGraphs[side] };
    },
    services: {
      setStatus() {},
      logProcess(level, phase, message, details) {
        logs.push({ level, phase, message, details });
        throw new Error("failed sink");
      }
    } });
  return { state, primitive, elements, controller, logs };
}

test("clearing an Inspector target blocks a direct cell edit until a primitive is selected again", () => {
  const { controller, elements, primitive, logs } = fixture();
  controller.updateCellDefinitionControls(primitive);
  assert.equal(elements.editCellDefinitionButton.disabled, false);
  controller.updateCellDefinitionControls(null);
  assert.equal(elements.editCellDefinitionButton.disabled, true);
  controller.openSelectedCellDefinition();
  assert.equal(elements.cellDefinitionDialog.open, false);
  controller.updateCellDefinitionControls(primitive);
  controller.openSelectedCellDefinition();
  assert.match(elements.cellDefinitionBody.innerHTML, /name="cellType" value="BUF"/);
  assert.equal(elements.cellDefinitionDialog.open, true);
  assert.deepEqual(logs, []);
});

test("button and click reject expressions, real submodules and projected summaries, including stale targets", () => {
  const { controller, elements, primitive, state, logs } = fixture();
  const expression = state.graph.nodes.find(node => node.operatorInfo?.origin === "expression");
  const instance = state.graph.nodes.find(node => node.referencedModuleName === "child");
  for (const invalid of [expression, instance,
    { ...primitive, hierarchyRootModuleName: "top", objectRef: { kind: "cell", localId: "u" } },
    { ...primitive, ref: { ...primitive.ref, providerObjectRef: { kind: "cell", canonicalId: "u" } } }]) {
    state.fullGraph = state.graph = { nodes: [primitive] };
    state.selectedNodeId = primitive.id;
    controller.updateCellDefinitionControls(primitive);
    state.fullGraph = state.graph = { nodes: [invalid] };
    state.selectedNodeId = invalid.id;
    controller.openSelectedCellDefinition();
    assert.equal(elements.cellDefinitionDialog.open, false);
    controller.updateCellDefinitionControls(invalid);
    assert.equal(elements.editCellDefinitionButton.disabled, true);
    controller.openSelectedCellDefinition();
    assert.equal(elements.cellDefinitionDialog.open, false);
  }
  assert.deepEqual(logs, []);
});

test("Compare edits the active side only and rechecks snapshot ownership at click time", () => {
  let pinned = false;
  const { controller, elements, state, logs } = fixture(side => ({ pinned: side === "right" && pinned }));
  const right = state.compare.graphs.right.nodes.find(node => node.id === "cell:v");
  controller.updateCellDefinitionControls();
  Object.assign(state.compare, { active: true, selectedKind: "cell", selectedName: "v", selectedSide: "right" });
  controller.openSelectedCellDefinition();
  assert.equal(elements.cellDefinitionDialog.open, false, "the previous Single target cannot authorize another cell");
  controller.updateCellDefinitionControls(right);
  assert.equal(elements.editCellDefinitionButton.disabled, false);
  controller.openSelectedCellDefinition();
  assert.match(elements.cellDefinitionBody.innerHTML, /name="cellType" value="INV"/);
  controller.closeCellDefinitionDialog();
  pinned = true;
  controller.openSelectedCellDefinition();
  assert.equal(elements.cellDefinitionDialog.open, false);
  controller.updateCellDefinitionControls(right);
  assert.equal(elements.editCellDefinitionButton.disabled, true);
  state.compare.selectedSide = null;
  controller.updateCellDefinitionControls();
  assert.equal(elements.editCellDefinitionButton.disabled, true);
  controller.openSelectedCellDefinition();
  assert.equal(elements.cellDefinitionDialog.open, false);
  assert.deepEqual(logs, []);
});

test("failed source validation disables cell editing and preserves the original scoped exception", () => {
  const error = new Error("source unavailable", { cause: new Error("stale revision") });
  let fault;
  const { controller, elements, state, logs } = fixture(() => {
    if (fault) throw fault;
    return { pinned: false };
  });
  Object.assign(state.compare, { active: true, selectedKind: "cell", selectedName: "v", selectedSide: "right" });
  controller.updateCellDefinitionControls();
  fault = error;
  controller.openSelectedCellDefinition();
  assert.equal(elements.cellDefinitionDialog.open, false);
  assert.equal(elements.editCellDefinitionButton.disabled, true);
  controller.updateCellDefinitionControls();
  controller.openSelectedCellDefinition();
  assert.equal(logs.length, 1);
  const { details } = logs[0];
  assert.equal(details.error, error);
  assert.equal(details.operation, "cell-config.selection");
  assert.equal(details.moduleName, "child");
  assert.equal(details.side, "right");
  assert.equal(details.sessionId, "compare:right");
  const log = createProcessLog();
  log.append(logs[0]);
  assert.equal(JSON.parse(log.toJsonLines()).details.error.cause.message, "stale revision");
  fault = null;
  controller.updateCellDefinitionControls();
  assert.equal(elements.editCellDefinitionButton.disabled, false);
  fault = Object.assign(new Error("cancel"), { name: "AbortError" });
  controller.updateCellDefinitionControls();
  assert.equal(logs.length, 1);
  fault = error;
  controller.updateCellDefinitionControls();
  assert.equal(logs.length, 2);
});

test("a failed dialog launch cannot leave an invisible draft available for saving", () => {
  const { controller, elements, logs } = fixture();
  const error = new Error("dialog unavailable");
  elements.cellDefinitionDialog.showModal = () => { throw error; };
  controller.updateCellDefinitionControls();
  controller.openSelectedCellDefinition();
  controller.saveActiveCellDefinition({ preventDefault() {} });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].details.error, error);
  assert.equal(logs[0].details.operation, "cell-config.open");
  assert.equal(logs[0].details.sessionId, "single:primary");
  assert.equal(logs[0].details.nodeId, "cell:u");
});

test("a primitive named constructor cannot inherit a saved Cell Config rule", () => {
  const { controller, elements, logs } = fixture(undefined, "constructor");
  controller.updateCellDefinitionControls();
  controller.openSelectedCellDefinition();
  assert.equal(elements.cellDefinitionDialog.open, true);
  assert.equal(elements.deleteCellDefinitionButton.disabled, true);
  assert.match(elements.cellDefinitionBody.innerHTML, /name="cellType" value="constructor"/);
  assert.deepEqual(logs, []);
});
