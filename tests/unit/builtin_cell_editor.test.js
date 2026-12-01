import assert from "node:assert/strict";
import test from "node:test";
import { createCellConfigController, cellConfigPorts } from "../../src/app/cell_config_controller.js";
import { collectCellTypeSummary, createInferredCellDefinition } from "../../src/domains/netlist/cell_definition_query.js";
import { createEmptyCellConfig, parseCellConfig, serializeCellConfig } from "../../src/infer/cellConfig.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { createCellConfigUseCases } from "../../src/domains/netlist/cell_config_use_cases.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { netlistPathIndex } from "../../src/domains/netlist/show_path.js";
import { createProcessLog } from "../../src/app/processLog.js";

test("editor suggestions retain a rejected builtin interface as a boundary", () => {
  const summary = { cellType: "INV_X1", displayName: "INV_X1",
    pins: ["A", "Y"].map((canonicalName) => ({ canonicalName })) };
  assert.equal(createInferredCellDefinition(summary).gateKind, "BLACKBOX");
  assert.equal(createInferredCellDefinition(summary, { builtinCellRecognition: false }).gateKind, "INV");
  const complex = { cellType: "AOI21_X1", displayName: "AOI21_X1",
    pins: ["A", "B1", "B2", "ZN"].map((canonicalName) => ({ canonicalName })) };
  assert.equal(createInferredCellDefinition(complex).gateKind, "AOI");
  assert.equal(createInferredCellDefinition(complex).pins.ZN, "output");
});

test("editor UI and commands use the current provider without persisting inferred definitions", () => {
  const type = "sg13g2_buf_1";
  const design = parseVerilog(`module top(input a,output y); ${type} u(.A(a),.X(y)); endmodule`);
  const state = { design, cellConfig: createEmptyCellConfig(), selectedNodeId: "cell:u",
    fullGraph: { nodes: [{ id: "cell:u", kind: "cell", ref: { type } }] } };
  const original = structuredClone(state.cellConfig);
  const elements = { cellDefinitionBody: {}, deleteCellDefinitionButton: {},
    cellDefinitionDialog: { open: false, showModal() { this.open = true; }, close() { this.open = false; } } };
  let providerId;
  const controller = createCellConfigController({ state, elements, services: {
    getCurrentLayoutProvider: () => ({ id: providerId }),
    cellConfigUseCases: { set() { assert.fail("opening or querying the editor must not save a definition"); } }
  } });
  assert.ok(cellConfigPorts.services.includes("getCurrentLayoutProvider"));
  for (const id of ["native-layered", "simple-layered", "elk-layered"]) {
    providerId = id;
    const kind = id === "simple-layered" ? "BLACKBOX" : "AUTO";
    const direction = id === "simple-layered" ? "input" : "output";
    controller.openSelectedCellDefinition();
    assert.match(elements.cellDefinitionBody.innerHTML, new RegExp(`<option value="${kind}" selected>`));
    controller.closeCellDefinitionDialog();
    for (const name of ["cell-config show", "cell-config edit"]) {
      const result = controller.runCellConfigCommand({ name, args: [type], opts: {} });
      assert.equal(result.definition.gateKind, kind);
      assert.equal(result.definition.pins.X, direction);
      assert.equal(result.saved, null);
    }
    assert.match(elements.cellDefinitionBody.innerHTML, new RegExp(`<option value="${kind}" selected>`));
    controller.closeCellDefinitionDialog();
  }
  assert.deepEqual(state.cellConfig, original);
  const saved = { displayName: "user buffer", gateKind: "BLACKBOX", pins: { A: "input", X: "output" } };
  state.cellConfig.cells[type] = saved;
  for (const id of ["native-layered", "simple-layered"]) {
    providerId = id;
    const result = controller.runCellConfigCommand({ name: "cell-config edit", args: [type], opts: {} });
    assert.equal(result.definition, saved);
    assert.equal(result.saved, saved);
    assert.match(elements.cellDefinitionBody.innerHTML, /<option value="BLACKBOX" selected>/);
  }
  assert.equal(collectCellTypeSummary(design, type).instanceCount, 1);
});

test("canonical pin summaries merge ordinary and escaped spellings before builtin matching", () => {
  for (const instances of [
    "AND2_X1 U(.A1(a),.A2(b),.ZN(y)); AND2_X1 V(.\\A1 (a),.A2(b),.ZN(z));",
    "AND2_X1 V(.\\A1 (a),.A2(b),.ZN(z)); AND2_X1 U(.A1(a),.A2(b),.ZN(y));"
  ]) {
    const design = parseVerilog(`module m(input a,input b,output y,output z); ${instances} endmodule`);
    const summary = collectCellTypeSummary(design, "AND2_X1");
    assert.equal(summary.pins.length, 3);
    assert.deepEqual(summary.pins.find((pin) => pin.canonicalName === "A1"), { name: "A1", canonicalName: "A1", count: 2 });
    assert.equal(createInferredCellDefinition(summary).gateKind, "AND");
  }
});

test("summary matching does not unescape canonical cell types a second time", () => {
  const design = parseVerilog("module top(input a,input b,output y,output z); " +
    "AND2_X1 U(.A1(a),.A2(b),.ZN(y)); \\\\AND2_X1 V(.A1(a),.A2(b),.ZN(z)); endmodule");
  const ordinary = collectCellTypeSummary(design, "AND2_X1");
  const literal = collectCellTypeSummary(design, "\\AND2_X1");
  assert.equal(ordinary.instanceCount, 1);
  assert.equal(literal.instanceCount, 1);
  assert.equal(literal.cellType, "\\AND2_X1");
  assert.notEqual(createInferredCellDefinition(literal, { preferAutomatic: true }).gateKind, "AUTO");
});

function editor(type, inputs, outputs, { provider = "native-layered", save, logSink } = {}) {
  const pins = [...inputs, ...outputs];
  const design = parseVerilog(`module top(${pins.map((pin) => `${inputs.includes(pin) ? "input" : "output"} n_${pin}`).join(",")});
    ${type} G(${pins.map((pin) => `.${pin}(n_${pin})`).join(",")}); endmodule`);
  const state = { design, cellConfig: createEmptyCellConfig(), selectedNodeId: "cell:G", compare: { active: true },
    currentModule: design.modules[0], fullGraph: buildSchematicGraph(design.modules[0]) };
  const formFields = new Map(), pinFields = [];
  const elements = { cellDefinitionBody: {}, deleteCellDefinitionButton: {}, editCellDefinitionButton: {},
    exportCellConfigButton: {}, resetCellConfigButton: {},
    cellDefinitionForm: { querySelector: (key) => formFields.get(key), querySelectorAll: () => pinFields },
    cellDefinitionDialog: { open: false, showModal() { this.open = true; }, close() { this.open = false; } } };
  const logs = createProcessLog(), captured = [];
  const controller = createCellConfigController({ state, elements, services: {
    getCurrentLayoutProvider: () => ({ id: provider }), renderCompareGraphs() {}, setStatus() {},
    logProcess: logSink || ((level, phase, message, details) => {
      captured.push({ level, phase, message, details }); logs.append({ level, phase, message, details });
    }),
    cellConfigUseCases: createCellConfigUseCases({ save: save || ((bundle) => parseCellConfig(serializeCellConfig(bundle))) })
  } });
  const command = (name, args = []) => controller.runCellConfigCommand({ name, args, opts: {} });
  const open = () => {
    command("cell-config edit", [type]);
    const definition = state.cellConfig.cells[type];
    const inferred = createInferredCellDefinition(collectCellTypeSummary(design, type), {
      builtinCellRecognition: provider !== "simple-layered", preferAutomatic: true
    });
    const draft = definition || inferred;
    formFields.set("#cellDefinitionGateKind", { value: draft.gateKind });
    formFields.set("#cellDefinitionDisplayName", { value: draft.displayName });
    pinFields.splice(0, pinFields.length, ...Object.entries({ ...inferred.pins, ...draft.pins })
      .map(([pin, value]) => ({ dataset: { cellConfigPin: pin }, value })));
  };
  const graph = () => buildSchematicGraph(design.modules[0], { cellConfig: state.cellConfig,
    builtinCellRecognition: provider !== "simple-layered" });
  const path = () => {
    const result = netlistPathIndex(graph()).query({ enabled: true, starts: [], ends: ["output:n_" + outputs[0]] });
    return { status: result.status, nodes: [...result.nodeIds].sort(), starts: result.starts };
  };
  return { state, elements, controller, command, open, formFields, pinFields, logs, captured, graph, path,
    save: () => controller.saveActiveCellDefinition({ preventDefault() {} }) };
}

test("Auto editor save, display-only edits and persisted reopen retain complex and constant dependencies", () => {
  for (const provider of ["native-layered", "elk-layered"]) {
    for (const [type, inputs, outputs] of [
      ["AOI21_X1", ["A", "B1", "B2"], ["ZN"]], ["FA_X1", ["A", "B", "CI"], ["CO", "S"]],
      ["LOGIC0_X1", [], ["Z"]]
    ]) {
      const f = editor(type, inputs, outputs, { provider }), before = f.path();
      f.open();
      assert.match(f.elements.cellDefinitionBody.innerHTML, /value="AUTO" selected/);
      f.save();
      assert.equal(f.state.cellConfig.cells[type].gateKind, "AUTO");
      assert.deepEqual(f.state.cellConfig.cells[type].pins, {});
      assert.deepEqual(f.path(), before);
      f.open(); f.formFields.get("#cellDefinitionDisplayName").value = "renamed cell"; f.save();
      assert.equal(f.state.cellConfig.cells[type].displayName, "renamed cell");
      assert.deepEqual(f.state.cellConfig.cells[type].pins, {});
      assert.deepEqual(f.path(), before);
      f.open(); f.command("cell-config save");
      assert.deepEqual(f.path(), before, "command saves use the same sparse Auto definition");
      assert.equal(f.graph().nodes.find((node) => node.id === "cell:G").inferenceSource, "builtin");
      assert.equal(f.logs.entries({ level: "error" }).length, 0);
    }
  }
});

test("Auto and explicit BLACKBOX retain edited pin directions while valid structural inputs still traverse", () => {
  const f = editor("AOI21_X1", ["A", "B1", "B2"], ["ZN"]);
  f.open(); f.pinFields.find((pin) => pin.dataset.cellConfigPin === "A").value = "unknown"; f.save();
  assert.deepEqual(f.state.cellConfig.cells.AOI21_X1.pins, { A: "unknown" });
  assert.equal(f.path().status, "partial");
  f.open(); f.save();
  assert.deepEqual(f.state.cellConfig.cells.AOI21_X1.pins, { A: "unknown" });
  f.open(); f.formFields.get("#cellDefinitionGateKind").value = "BLACKBOX"; f.save();
  assert.equal(f.graph().nodes.find((node) => node.id === "cell:G").inferenceSource, "user-config");
  assert.equal(f.path().status, "partial");
  assert.ok(f.path().nodes.includes("input:n_B1"));
  assert.ok(f.path().nodes.includes("input:n_B2"));
  const explicitPins = { ...f.state.cellConfig.cells.AOI21_X1.pins };
  f.open(); f.formFields.get("#cellDefinitionGateKind").value = "AUTO"; f.save();
  assert.deepEqual(f.state.cellConfig.cells.AOI21_X1.pins, explicitPins);
  assert.equal(f.path().status, "partial", "switching an existing definition to Auto does not discard explicit pin overrides");
});

test("Simple retains its legacy inferred editor and does not offer new Auto defaults", () => {
  const f = editor("AOI21_X1", ["A", "B1", "B2"], ["ZN"], { provider: "simple-layered" });
  f.open();
  assert.match(f.elements.cellDefinitionBody.innerHTML, /value="BLACKBOX" selected/);
  assert.doesNotMatch(f.elements.cellDefinitionBody.innerHTML, /value="AUTO"/);
  f.save();
  assert.equal(f.state.cellConfig.cells.AOI21_X1.gateKind, "BLACKBOX");
});

test("Auto save failures retain config and editor, reporting original error once in details and JSONL", () => {
  const original = Object.assign(new Error("storage denied", { cause: new Error("quota exhausted") }), { code: "QUOTA" });
  const f = editor("AOI21_X1", ["A", "B1", "B2"], ["ZN"], { save: () => { throw original; } });
  const before = f.state.cellConfig;
  f.open(); f.save();
  assert.equal(f.state.cellConfig, before);
  assert.equal(f.elements.cellDefinitionDialog.open, true);
  assert.equal(f.captured.length, 1);
  assert.equal(f.captured[0].details.error, original);
  const entry = f.logs.entries()[0], exported = JSON.parse(f.logs.toJsonLines());
  assert.equal(entry.details.operation, "save-cell-config");
  assert.equal(entry.details.code, "QUOTA");
  assert.equal(entry.details.cellType, "AOI21_X1");
  assert.equal(entry.details.view, "compare");
  assert.equal(entry.details.moduleName, "top");
  assert.match(entry.details.error.stack, /storage denied/);
  assert.equal(entry.details.error.cause.message, "quota exhausted");
  assert.deepEqual(exported.details, entry.details);
  const brokenSink = editor("AOI21_X1", ["A", "B1", "B2"], ["ZN"], {
    save: () => { throw original; }, logSink: () => { throw new Error("logging unavailable"); }
  });
  brokenSink.open(); assert.doesNotThrow(() => brokenSink.save());
  assert.deepEqual(brokenSink.state.cellConfig, createEmptyCellConfig());
  assert.equal(brokenSink.elements.cellDefinitionDialog.open, true);
});
