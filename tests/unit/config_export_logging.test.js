import assert from "node:assert/strict";
import test from "node:test";
import { createCellConfigController } from "../../src/app/cell_config_controller.js";
import { createGoldenController } from "../../src/app/golden_controller.js";
import { createCellConfigUseCases } from "../../src/domains/netlist/cell_config_use_cases.js";
import { createAppState } from "../../src/app/appState.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { createEmptyCellConfig, setCellConfigDefinition, serializeCellConfig } from "../../src/infer/cellConfig.js";

function logging() {
  const log = createProcessLog(), statuses = [];
  return { log, statuses, services: {
    logProcess: (level, phase, message, details) => log.append({ level, phase, message, details }),
    setStatus: (message) => statuses.push(message)
  } };
}

function configHarness({ save = (bundle) => bundle, refresh = () => {}, confirmChange = async () => true } = {}) {
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  state.cellConfig = setCellConfigDefinition(createEmptyCellConfig(), "X", { gateKind: "BUF", pins: {} });
  state.fullGraph = { nodes: [{ id: "cell:u1", kind: "cell", ref: { type: "X" } }], edges: [] };
  state.selectedNodeId = "cell:u1";
  const elements = {
    cellDefinitionBody: {}, deleteCellDefinitionButton: {}, editCellDefinitionButton: {},
    exportCellConfigButton: {}, resetCellConfigButton: {},
    cellDefinitionDialog: { open: false, showModal() { this.open = true; }, close() { this.open = false; } },
    cellDefinitionForm: { querySelectorAll: () => [], querySelector: () => ({ value: "INV" }) }
  };
  const logged = logging();
  const controller = createCellConfigController({ state, elements, confirmChange, services: {
    ...logged.services, cellConfigUseCases: createCellConfigUseCases({ save }), renderCompareGraphs: refresh,
    getCurrentLayoutProvider: () => getLayoutProvider(state.layoutProviderId)
  } });
  controller.openSelectedCellDefinition();
  // Open the Single target before testing a refresh in Compare.
  state.compare.active = true;
  return { ...logged, controller, state, elements };
}

async function runConfigAction(controller, action, config) {
  if (action === "save") return controller.saveActiveCellDefinition({ preventDefault() {} });
  if (action === "delete") return controller.deleteActiveCellDefinition();
  if (action === "reset") return controller.resetAllCellConfig();
  const target = { value: "cells.json", files: [{ name: "cells.json", text: async () => serializeCellConfig(config) }] };
  await controller.handleCellConfigImport({ target });
  assert.equal(target.value, "");
}

for (const action of ["save", "delete", "reset", "import"]) {
  test(`Cell Config ${action} storage failure keeps prior state and logs the actual cause`, async () => {
    const failure = new Error("write denied", { cause: new Error("storage full") });
    failure.code = "QUOTA";
    const { controller, state, elements, log, statuses } = configHarness({
      save() { throw failure; }, refresh() { assert.fail("must not refresh after failed persistence"); }
    });
    const previous = state.cellConfig;
    await runConfigAction(controller, action, previous);
    assert.strictEqual(state.cellConfig, previous);
    assert.equal(elements.cellDefinitionDialog.open, true);
    assert.equal(log.size, 1);
    const [entry] = log.entries({ phase: "persistence", level: "error" });
    assert.equal(entry.details.operation, `${action}-cell-config`);
    assert.equal(entry.details.error.stack, failure.stack);
    assert.equal(entry.details.error.cause.message, "storage full");
    assert.equal(entry.details.error.code, "QUOTA");
    if (action === "import") assert.equal(entry.details.fileName, "cells.json");
    assert.match(statuses.at(-1), /could not be saved/);
  });

  test(`Cell Config ${action} refresh failure is distinct from a successful save`, async () => {
    const { controller, state, log, statuses } = configHarness({ refresh() { throw new Error("refresh unavailable"); } });
    const previous = state.cellConfig;
    await runConfigAction(controller, action, previous);
    assert.notStrictEqual(state.cellConfig, previous);
    assert.equal(log.entries({ phase: "persistence", level: "info" }).length, 1);
    assert.equal(log.entries({ phase: "persistence", level: "error" }).length, 0);
    const [entry] = log.entries({ phase: "render", level: "error" });
    assert.equal(entry.details.operation, `${action}-cell-config`);
    assert.match(entry.details.error.stack, /refresh unavailable/);
    assert.match(statuses.at(-1), /saved, but workspace refresh failed/);
  });
}

test("cancelled Cell Config reset and conflicting import do not write or log errors", async () => {
  const { controller, state, log } = configHarness({ confirmChange: async () => false, save() { assert.fail("cancelled"); } });
  const previous = state.cellConfig;
  await runConfigAction(controller, "reset", previous);
  await runConfigAction(controller, "import", previous);
  assert.strictEqual(state.cellConfig, previous);
  assert.equal(log.size, 0);
});

for (const action of ["import", "reset"]) {
  test(`Cell Config ${action} reports a failed confirmation once and can retry`, async () => {
    const failure = Object.assign(new Error("modal failed", { cause: new Error("bad host") }), { code: "MODAL" });
    let attempts = 0;
    const { controller, state, log, statuses } = configHarness({ confirmChange: async () => {
      if (!attempts++) throw failure;
      return true;
    } });
    const original = state.cellConfig;
    await runConfigAction(controller, action, original);
    assert.strictEqual(state.cellConfig, original);
    assert.equal(log.size, 1);
    const [entry] = log.entries({ phase: "render", level: "error" });
    assert.equal(entry.details.operation, `cell-config.confirm-${action}`);
    assert.equal(entry.details.code, `cell-config.confirm-${action}.failed`);
    assert.equal(entry.details.view, "compare");
    assert.equal(entry.details.recovery, "kept-definitions");
    assert.ok(entry.details.requestId);
    assert.equal(entry.details.error.stack, failure.stack);
    assert.equal(entry.details.error.code, "MODAL");
    assert.equal(entry.details.error.cause.message, "bad host");
    if (action === "import") {
      assert.equal(entry.details.fileName, "cells.json");
      assert.equal(entry.details.conflictCount, 1);
    }
    assert.deepEqual(JSON.parse(log.toJsonLines()).details, entry.details);
    assert.match(statuses.at(-1), /confirmation failed/);
    await runConfigAction(controller, action, original);
    assert.notStrictEqual(state.cellConfig, original);
  });
}

test("Golden preflight preserves a graph reader failure before serialization", () => {
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  const { log, services } = logging();
  const failure = new Error("graph read failed", { cause:new Error("unavailable nodes") });
  state.currentModule = { name:"top" };
  state.singleWorkspaceIdentity = {};
  state.graph = { get nodes() { throw failure; } };
  const controller = createGoldenController({ state, elements:{}, services });
  controller.saveLayoutGolden();
  assert.throws(() => controller.saveLayoutGolden(true), error => error === failure);
  const [entry] = log.entries();
  assert.equal(log.size, 1);
  assert.equal(entry.details.operation, "export-golden");
  assert.equal(entry.details.error.stack, failure.stack);
  assert.equal(JSON.parse(log.toJsonLines()).details.error.cause.message, "unavailable nodes");
});

test("remote SVG capture preserves the serializer cause for the command diagnostic", () => {
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  const {log,services} = logging();
  const controller = createGoldenController({state,elements:{},services});
  assert.throws(() => controller.exportCurrentSvg(null,true),{code:"WORKSPACE_UNAVAILABLE"});
  state.currentModule = {name:"top"};
  state.singleWorkspaceIdentity = {};
  state.graph = { nodes: [{ id: "cell:u" }], edges: [] };
  const failure = new Error("scene read failed",{cause:new Error("original cause")});
  Object.defineProperty(state,"scene",{get() { throw failure; }});
  assert.throws(() => controller.exportCurrentSvg(null,true),error => error === failure);
  assert.equal(log.size,0);
});

for (const operation of ["export-svg", "export-golden", "export-cell-config"]) {
  for (const stage of ["download", "serialize"]) {
    test(`${operation} ${stage} failure has export context and never claims success`, () => {
      const state = createAppState(DEFAULT_LAYOUT_POLICY);
      state.currentModule = { name: "top", displayName: "top" };
      state.singleWorkspaceIdentity = {};
      const node = { id: "cell:u", x: 0, y: 0, width: 80, height: 60 };
      state.graph = { nodes: [node], edges: [], moduleName: "top", width: 80, height: 60 };
      state.autoGraph = state.graph;
      state.scene = { kind: "svg-scene.v1", bounds: { width: 0, height: 0 }, edgeCount: 0, nodeCount: 0,
        readEdges: () => [], readNodes: () => [] };
      const failure = new Error("download refused");
      let downloads = 0;
      if (stage === "serialize") {
        state.scene = null;
        state.cellConfig = { kind: "invalid" };
        // Leave the empty-view preflight intact and fail inside the serializer.
        if (operation === "export-golden") Object.defineProperty(node, "x", { get() { throw failure; } });
      }
      const { log, statuses, services } = logging();
      const download = () => { downloads++; throw failure; };
      services.browserDownload = { text: download, json: download };
      if (operation === "export-cell-config") createCellConfigController({ state, elements: {}, services }).exportCellConfig();
      else {
        const controller = createGoldenController({ state, elements: {}, services });
        if (operation === "export-svg") controller.exportCurrentSvg();
        else controller.saveLayoutGolden();
      }
      assert.equal(downloads, stage === "download" ? 1 : 0);
      assert.equal(log.size, 1);
      const [entry] = log.entries({ phase: "export", level: "error" });
      assert.equal(entry.details.operation, operation);
      assert.ok(entry.details.fileName);
      assert.ok(entry.details.error.stack);
      if (stage === "download" || operation === "export-golden") assert.equal(entry.details.error.stack, failure.stack);
      assert.equal(statuses.length, 1);
      assert.match(statuses[0], /export failed/);
    });
  }
}
