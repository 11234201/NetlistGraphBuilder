import {
  renderCellDefinitionEditor,
  readCellDefinitionEditor
} from "../ui/cellDefinitionPanel.js";
import { confirmCellConfigChange } from "../ui/cell_config_confirmation.js";
import { collectCellTypeSummary, createCellDefinitionDraft, prepareCellDefinitionSave } from "../domains/netlist/cell_definition_query.js";
import { findCompareNode, getCompareNodeName } from "../domains/netlist/compare_objects.js";
import { isExpressionNode } from "../domains/netlist/expression_objects.js";
import { canonicalCellType, serializeCellConfig, summarizeCellConfig } from "../infer/cellConfig.js";
import { resolveCellConfigRefreshView } from "./graphWorkspace.js";
import { errorMessage } from "../foundation/log_details.js";
import { writeProcessLogSafely } from "./processLog.js";

function describeConfig(config) {
  const { cells, operators, settings } = summarizeCellConfig(config);
  return `${cells} cell(s), ${operators} operator(s), ${settings} setting(s)`;
}

function editablePrimitive(node) {
  return node?.kind === "cell" && Boolean(node.ref?.type) && !node.referencedModuleName && !isExpressionNode(node) &&
    !node.objectRef && !node.providerObjectRef && !node.ref.providerObjectRef;
}

function sameEditTarget(a, b) {
  return a.side === b.side && a.moduleName === b.moduleName && a.nodeId === b.nodeId && a.cellType === b.cellType;
}

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createCellConfigController({ state, elements, services, readAnalysisTarget = () => null,
  readCompareSelection = () => null, readCompareSource, present = (action) => action(),
  confirmChange = confirmCellConfigChange }) {
  let activeCellDefinition = null;
  let activeDraft = null;
  let inspectedCell, failedSelection;
  let confirming = false, confirmationId = 0;
  const createDraft = (summary, saved = null) => createCellDefinitionDraft(summary, saved, { operatorProfiles: state.cellConfig?.operatorProfiles });

  // An omitted argument requests a fresh lookup. Explicit null clears the
  // Inspector target even if a previous graph selection is still retained.
  function readEditTarget(node) {
    if (node === null) {
      failedSelection = null;
      return null;
    }
    const compare = state.compare?.active;
    let side = null, name, moduleName, sessionId = compare ? undefined : "single:primary";
    try {
      const selection = compare ? readCompareSelection() : null;
      if (compare && (!selection?.side || selection.kind !== "cell")) return null;
      side = selection?.side ?? null;
      if (side) sessionId = `compare:${side}`;
      name = compare ? selection.name : state.selectedNodeId;
      const graph = compare ? selection.graph : state.fullGraph || state.graph;
      if (!name || !graph) return null;
      moduleName = graph.moduleName || (compare ? undefined : state.currentModule?.name);
      if (node === undefined) node = compare ? findCompareNode(graph, "cell", name) : graph.nodes.find(item => item.id === name);
      if (!editablePrimitive(node) || (node.id !== name && (!side || getCompareNodeName(node) !== name))) return null;
      if (side && readCompareSource(side).pinned) return null;
      failedSelection = null;
      return { side, moduleName, nodeId: node.id, cellType: node.ref.type, sessionId };
    } catch (error) {
      if (error?.name === "AbortError" || error?.code === "CANCELLED") return null;
      const key = JSON.stringify([sessionId, moduleName, name]);
      if (failedSelection !== key) {
        failedSelection = key;
        reportFailure(error, "navigation", "Could not check the Cell Config selection", {
          operation: "cell-config.selection", side, moduleName, sessionId, selectedName: name
        });
      }
      return null;
    }
  }

  function openSelectedCellDefinition() {
    if (readAnalysisTarget()) return;
    const target = inspectedCell === null ? null : readEditTarget();
    if (!target || (inspectedCell && !sameEditTarget(target, inspectedCell))) {
      inspectedCell = null;
      if (elements.editCellDefinitionButton) elements.editCellDefinitionButton.disabled = true;
      if (!failedSelection) services.setStatus("Select a primitive cell first");
      return;
    }
    try {
      openEditor(target.cellType);
    } catch (error) {
      activeCellDefinition = null;
      activeDraft = null;
      if (error?.name === "AbortError" || error?.code === "CANCELLED") return;
      reportFailure(error, "render", "Could not open the Cell Config editor", {
        operation: "cell-config.open", ...target
      });
    }
  }

  function openEditor(cellType) {
    activeCellDefinition = collectCellTypeSummary(state.design, cellType);
    const saved = Object.hasOwn(state.cellConfig.cells, cellType) ? state.cellConfig.cells[cellType] : null;
    activeDraft = createDraft(activeCellDefinition, saved);
    if (saved) {
      activeCellDefinition.displayName = saved.displayName || activeCellDefinition.displayName;
      const connected = new Set(activeCellDefinition.pins.map(pin => pin.canonicalName));
      for (const name of Object.keys(saved.pins).sort()) {
        if (!connected.has(name)) activeCellDefinition.pins.push({name,canonicalName:name,count:0});
      }
    }
    elements.cellDefinitionBody.innerHTML = renderCellDefinitionEditor(activeCellDefinition, activeDraft.definition, activeDraft);
    elements.deleteCellDefinitionButton.disabled = !saved;
    if (!elements.cellDefinitionDialog.open) elements.cellDefinitionDialog.showModal();
  }

  function closeCellDefinitionDialog() {
    if (elements.cellDefinitionDialog.open) elements.cellDefinitionDialog.close();
    activeCellDefinition = null;
    activeDraft = null;
  }

  function saveActiveCellDefinition(event) {
    event.preventDefault();
    if (!activeCellDefinition) return;
    const cellType = activeCellDefinition.cellType;
    commitConfigChange("save-cell-config", () => services.cellConfigUseCases.set(state.cellConfig, cellType,
      prepareCellDefinitionSave(readCellDefinitionEditor(elements.cellDefinitionForm, activeCellDefinition), activeDraft)),
      `${cellType}: Cell Config saved`, { cellType }, true);
  }

  function deleteActiveCellDefinition() {
    if (!activeCellDefinition) return;
    const cellType = activeCellDefinition.cellType;
    commitConfigChange("delete-cell-config", () => services.cellConfigUseCases.remove(state.cellConfig, cellType),
      `${cellType}: saved Cell Config deleted`, { cellType }, true);
  }

  async function confirmAndCommit(options, commit) {
    const original = state.cellConfig;
    const operation = options.conflicts ? "cell-config.confirm-import" : "cell-config.confirm-reset";
    const details = {
      operation, requestId: `cell-config-${++confirmationId}`, scope: "browser-origin",
      view: state.compare?.active ? "compare" : "single", moduleName: state.currentModule?.name,
      fileName: options.fileName, conflictCount: options.conflicts?.length, recovery: "kept-definitions"
    };
    if (confirming) {
      // A file selected before this dialog opened may finish reading behind it.
      if (options.conflicts) writeProcessLogSafely(services.logProcess, "warning", "import",
        `Another Cell Config confirmation is open. Import ${options.fileName} again after closing it.`,
        { ...details, code: `${operation}.busy` });
      return;
    }
    let accepted;
    confirming = true;
    try {
      accepted = await present(() => confirmChange(elements.resetCellConfigButton.ownerDocument, options));
    } catch (error) {
      if (error?.name !== "AbortError" && error?.code !== "CANCELLED") {
        reportFailure(error, "render", "Cell Config confirmation failed", { ...details, code: `${operation}.failed` });
      }
      return;
    } finally {
      confirming = false;
    }
    if (accepted === false) return;
    if (accepted !== true || !present(() => true)) {
      writeProcessLogSafely(services.logProcess, "warning", options.conflicts ? "import" : "persistence",
        `Cell Config ${options.fileName || "reset"} requires confirmation in the Netlist workspace. Definitions were not changed.`,
        { ...details, code: `${operation}.inactive` });
      return;
    }
    // The dialog does not block a remote command or a second file read. An
    // earlier decision must never replace definitions saved in the meantime.
    if (state.cellConfig !== original) {
      const message = "Cell Config changed during confirmation. Review the latest definitions and try again.";
      writeProcessLogSafely(services.logProcess, "warning", "persistence", message, { ...details, code: `${operation}.stale` });
      services.setStatus(message);
      return;
    }
    commit();
  }

  async function handleCellConfigImport(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const source = await file.text();
      const prepared = services.cellConfigUseCases.prepareImport(state.cellConfig, source);
      const commit = () => commitConfigChange("import-cell-config", () => services.cellConfigUseCases.commitImport(prepared),
        `Imported Cell Config ${file.name}: ${describeConfig(prepared.incoming)}`, { fileName: file.name });
      if (prepared.conflicts.length) await confirmAndCommit({ fileName: file.name, conflicts: prepared.conflicts }, commit);
      else commit();
    } catch (error) {
      reportFailure(error, "import", `Cell Config import failed ${file.name}`, { operation: "prepare-cell-config-import", fileName: file.name });
    } finally {
      if (event.target.files?.[0] === file) event.target.value = "";
    }
  }

  function exportCellConfig() {
    const fileName = "netlist-cell-config.json";
    try {
      services.browserDownload.text(`${serializeCellConfig(state.cellConfig)}\n`, fileName, "application/json");
      const message = `Exported Cell Config: ${describeConfig(state.cellConfig)}`;
      services.logProcess("info", "export", message, { operation: "export-cell-config", fileName });
      services.setStatus(message);
    } catch (error) {
      reportFailure(error, "export", "Cell Config export failed", { operation: "export-cell-config", fileName });
    }
  }

  function resetAllCellConfig() {
    const summary = summarizeCellConfig(state.cellConfig);
    if (!summary.hasData) return;
    return confirmAndCommit({ summary }, () => commitConfigChange("reset-cell-config", () => services.cellConfigUseCases.reset(),
      "All saved Cell Config definitions reset", { definitionCount: summary.cells, operators: summary.operators, settings: summary.settings }));
  }

  function reportFailure(error, phase, label, details) {
    const message = `${label}: ${errorMessage(error)}`;
    writeProcessLogSafely(services.logProcess, "error", phase, message, { error,
      code: error?.code || `${details.operation}.failed`,
      view: state.compare?.active ? "compare" : "single", moduleName: state.currentModule?.name, ...details });
    present(() => services.setStatus(message));
  }

  function commitConfigChange(operation, commit, message, details, closeEditor = false, strict = false) {
    try {
      state.cellConfig = commit();
    } catch (error) {
      if (strict) throw error;
      reportFailure(error, "persistence", "Cell Config change could not be saved", { operation, ...details });
      return;
    }
    writeProcessLogSafely(services.logProcess, "info", "persistence", message, { operation, ...details });
    try {
      present(() => {
        if (closeEditor) closeCellDefinitionDialog();
        rebuildAfterCellConfigChange(message);
      });
    } catch (error) {
      if (strict) throw error;
      reportFailure(error, "render", "Cell Config saved, but workspace refresh failed", { operation, ...details });
    }
  }

  function rebuildAfterCellConfigChange(message) {
    if (state.compare.active) {
      services.renderCompareGraphs();
    } else if (state.currentModule) {
      const selectedNodeId = state.selectedNodeId;
      const refreshView = resolveCellConfigRefreshView({
        module: state.currentModule,
        fullGraph: state.fullGraph,
        selectedNodeId,
        viewMode: state.viewMode,
        focusedRootNodeIds: state.focusedRootNodeIds,
        coneRootNodeId: state.coneRootNodeId
      }, services.SEARCH_FIRST_NODE_THRESHOLD);
      if (refreshView.viewMode === "focused" || refreshView.viewMode === "search-first") {
        services.replaceSingleFocusedRoots(refreshView.rootNodeIds ||
          (refreshView.coneRootNodeId ? [refreshView.coneRootNodeId] : []));
        if (refreshView.viewMode === "search-first") services.setSingleViewMode("search-first");
      } else {
        services.singleViewSession.dispatch({ type: "focus.clear" });
      }
      services.renderCurrentModuleGraph({
        readyMessage: message,
        onRendered: (graph) => {
          services.setSelectedNode(graph.nodes.some((node) => node.id === selectedNodeId) ? selectedNodeId : null);
          services.applyTransform();
        }
      });
    }
    updateCellDefinitionControls();
    services.setStatus(message);
  }

  function updateCellDefinitionControls(node) {
    inspectedCell = readEditTarget(node);
    elements.editCellDefinitionButton.disabled = !inspectedCell;
    const { hasData } = summarizeCellConfig(state.cellConfig);
    elements.exportCellConfigButton.disabled = !hasData;
    elements.resetCellConfigButton.disabled = !hasData;
  }

  function runCellConfigCommand({name, args, opts}) {
    const fail = (code, message) => { throw Object.assign(new Error(message), {code}); };
    const scope = "browser-origin";
    const requestedType = args[0];
    const exactType = state.design?.modules.some((module) => (module.cells || []).some((cell) => cell.type === requestedType)) ||
      Object.hasOwn(state.cellConfig.cells, requestedType);
    const type = exactType ? requestedType : canonicalCellType(requestedType);
    if (name === "cell-config export")
      return {text:serializeCellConfig(state.cellConfig) + "\n", name:"netlist-cell-config.json", mime:"application/json"};
    if (name === "cell-config show" || name === "cell-config edit") {
      const summary = collectCellTypeSummary(state.design, type);
      if (state.design?.modules.some(module => module.name === type)) fail("INVALID_CELL_TYPE", "Module definitions cannot be replaced");
      const saved = Object.hasOwn(state.cellConfig.cells, summary.cellType) ? state.cellConfig.cells[summary.cellType] : null;
      if (!summary.instanceCount && !saved) fail("CELL_TYPE_NOT_FOUND", "Unknown cell type");
      if (name === "cell-config edit") openEditor(type);
      return {scope, type:summary.cellType, saved, definition:saved || createDraft(summary).definition, instances:summary.instanceCount};
    }
    if (name === "cell-config delete" || name === "cell-config reset") {
      if (name.endsWith("reset") && !opts.confirm) fail("CONFIRM_REQUIRED", "Use --confirm to reset all cell definitions");
      if (type && !Object.hasOwn(state.cellConfig.cells,type)) fail("CELL_TYPE_NOT_FOUND","No saved definition for this type");
      commitConfigChange(name, () => type ? services.cellConfigUseCases.remove(state.cellConfig, type) : services.cellConfigUseCases.reset(),
        type ? "Deleted saved cell definition" : "Reset saved cell definitions", {cellType:type}, true, true);
      return {scope, savedCount:Object.keys(state.cellConfig.cells).length};
    }
    if (!activeCellDefinition || !elements.cellDefinitionDialog.open) fail("EDITOR_CLOSED", "Open a cell definition first");
    if (name === "cell-config cancel") { closeCellDefinitionDialog(); return {cancelled:true}; }
    const form = elements.cellDefinitionForm;
    if (name === "cell-config gate" || name === "cell-config pin") {
      const gate = name.endsWith("gate");
      const select = gate ? form.querySelector("#cellDefinitionGateKind") :
        [...form.querySelectorAll("[data-cell-config-pin]")].find(item => item.dataset.cellConfigPin === args[0]);
      const value = args[gate ? 0 : 1];
      if (!select || ![...select.options].some(option => option.value === value)) fail("INVALID_ARGUMENT","Unknown pin or editor value");
      select.value = value;
    }
    const cellType = activeCellDefinition.cellType;
    const definition = prepareCellDefinitionSave(readCellDefinitionEditor(form,activeCellDefinition), activeDraft);
    if (name === "cell-config save")
      commitConfigChange(name, () => services.cellConfigUseCases.set(state.cellConfig,cellType,definition),
        "Saved cell definition", {cellType}, true, true);
    return {scope, type:cellType, definition};
  }
  return Object.freeze({ runCellConfigCommand, openSelectedCellDefinition, closeCellDefinitionDialog, saveActiveCellDefinition, deleteActiveCellDefinition, handleCellConfigImport, exportCellConfig, resetAllCellConfig, rebuildAfterCellConfigChange, updateCellDefinitionControls });
}

export const cellConfigPorts = Object.freeze({
  state: [
    "cellConfig", "compare", "coneRootNodeId", "currentModule", "design", "focusedRootNodeIds",
    "fullGraph", "graph", "selectedNodeId", "viewMode"
  ],
  elements: [
    "cellDefinitionBody", "cellDefinitionDialog", "cellDefinitionForm", "deleteCellDefinitionButton",
    "editCellDefinitionButton", "exportCellConfigButton", "resetCellConfigButton"
  ],
  services: [
    "SEARCH_FIRST_NODE_THRESHOLD", "applyTransform", "browserDownload", "cellConfigUseCases",
    "renderCompareGraphs", "renderCurrentModuleGraph", "replaceSingleFocusedRoots", "setSelectedNode",
    "setSingleViewMode", "setStatus", "logProcess", "singleViewSession"
  ]
});
