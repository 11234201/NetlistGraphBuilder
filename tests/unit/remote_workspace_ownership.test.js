import assert from "node:assert/strict";
import test from "node:test";
import { createImportRequests } from "../../src/application/import_requests.js";
import { createWorkbenchActivity } from "../../src/application/workbench_activity.js";
import { createCellConfigUseCases } from "../../src/domains/netlist/cell_config_use_cases.js";
import { createEmptyCellConfig } from "../../src/infer/cellConfig.js";
import { createCellConfigController } from "../../src/app/cell_config_controller.js";
import { createLibraryWorkspaceRefresh } from "../../src/app/library_workspace_refresh.js";
import { createRemoteActivity } from "../../src/app/remote_activity.js";
import { createRemoteCellConfigImport } from "../../src/app/remote_cell_config.js";
import { createRemoteDesignCommands } from "../../src/app/remote_design_commands.js";
import { createRemoteFileImport } from "../../src/app/remote_file_import.js";
import { createRemoteRenderCompletion } from "../../src/app/remote_render_completion.js";
import { trackWorkspace } from "../../src/app/workspace_activity.js";

const source = JSON.stringify({ kind: "netlist-cell-config", version: 1,
  cells: { X: { gateKind: "BUF", pins: { A: "input", Z: "output" } } } });

for (const compare of [false, true]) {
  const view = compare ? "Compare" : "Single";
  const success = compare ? "onCommitted" : "onRendered";
  function fixture() {
    const cancellations = [];
    const activity = createWorkbenchActivity({ delayMs: 0, onCancelled: event => cancellations.push(event) });
    const state = { cellConfig: createEmptyCellConfig(), compare: { active: compare }, currentModule: { name: "top" } };
    const useCases = createCellConfigUseCases({ save: bundle => bundle });
    const renders = [];
    function render(options = {}) { renders.push(trackWorkspace(activity, options, state, compare)); }
    return { activity, cancellations, state, useCases, renders, render };
  }
  test(view + " remote Cell Config refresh borrows the batch activity until the response is ready", async () => {
    const { activity, cancellations, state, useCases, renders, render } = fixture();
    const remote = createRemoteActivity(activity, "p1");
    const refresh = createLibraryWorkspaceRefresh({
      readContext: () => ({ compareActive: compare, hasModule: true }),
      cancelJobs() {}, renderSingle: (_, options) => render(options), renderCompare: render
    });
    const loadCellConfig = createRemoteCellConfigImport({
      useCases, read: () => state.cellConfig, write: value => { state.cellConfig = value; }, refresh
    });
    const run = createRemoteFileImport({ loadCellConfig, context: () => ({ mode: view }),
      importRequests: createImportRequests(activity) });
    const request = { name: "cell-config import", id: "batch", opts: {}, files: [{ name: "cells.json", text: source }] };
    const execution = remote.execute(request, job => job.runActivity(() => run(job)));
    const [tracked] = renders;
    assert.equal(tracked.workspaceActivity.read().operation, "import.remote");
    tracked.onProgress({ phase: "layout" });
    assert.equal(activity.snapshot().foreground.phase, "layout");
    tracked[success]();
    assert.ok(tracked.workspaceActivity.isCurrent(), "the refresh cannot finish its caller");
    assert.equal((await execution).files[0].status, "committed");
    assert.equal(state.cellConfig.cells.X.gateKind, "BUF");
    assert.equal(activity.snapshot().foreground, null);
    assert.deepEqual(cancellations, []);
  });
  test(view + " local Cell Config refresh owns its activity when no outer import exists", async () => {
    const { activity, cancellations, state, useCases, renders, render } = fixture();
    const controller = createCellConfigController({ state,
      elements: { editCellDefinitionButton: {}, exportCellConfigButton: {}, resetCellConfigButton: {} },
      services: { cellConfigUseCases: useCases, singleViewSession: { dispatch() {} },
        renderCompareGraphs: render, renderCurrentModuleGraph: render, applyTransform() {}, setSelectedNode() {},
        logProcess() {}, setStatus() {} }
    });
    await controller.handleCellConfigImport({ target: { files: [{ name: "cells.json", text: async () => source }] } });
    const [tracked] = renders;
    assert.equal(tracked.workspaceActivity.read().operation, compare ? "view.compare" : "view.single");
    tracked[success]({ nodes: [] });
    assert.equal(state.cellConfig.cells.X.gateKind, "BUF");
    assert.equal(activity.snapshot().foreground, null);
    assert.deepEqual(cancellations, []);
  });
}

test("a stale library refresh cannot invalidate newer workspace jobs", async () => {
  const controller = new AbortController();
  controller.abort();
  const refresh = createLibraryWorkspaceRefresh({
    readContext: () => ({ hasModule: true }), cancelJobs: () => assert.fail(), renderSingle: () => assert.fail()
  });
  await assert.rejects(refresh(controller.signal), { name: "AbortError" });
});

test("Compare cone depth reads status only after the two-sided candidate commits", async () => {
  const completion = createRemoteRenderCompletion();
  const element = { value: "2" };
  let depth = 2, reads = 0, callbacks;
  const execute = createRemoteDesignCommands({
    completed: completion.run, settings: () => ({ active: () => true }), getElements: () => ({ coneDepthInput: element }),
    actions: {
      handleConeDepthChange({ target }) {
        callbacks = completion.callbacks({ onCommitted: () => { depth = Number(target.value); } }, "onCommitted");
      },
      runCompareCommand({ name }) {
        assert.equal(name, "compare status");
        reads++;
        return { depth };
      }
    }
  });
  const job = { name: "compare cone-depth", args: ["3"] };
  const result = execute(job);
  assert.equal(reads, 0);
  callbacks.onCommitted();
  assert.deepEqual(await result, { depth: 3 });
  const cancelled = execute({ ...job, args: ["4"] });
  callbacks.onCancelled();
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(depth, 3);
  assert.equal(reads, 1);
});
