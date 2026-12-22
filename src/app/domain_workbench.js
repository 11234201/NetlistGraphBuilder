import { defaultPanels, resetAigInspectorPages } from "./aig_panel_state.js";
import { commitAigView } from "./aig_view_commit.js";
import { createAigPanelActions } from "./aig_panel_actions.js";
import { createDomainViewCommands } from "./domain_view_commands.js";
import { aigEmptyView } from "../domains/aig/empty_view.js";
import { renderAigEmptyView } from "../ui/aig_empty_view.js";
import { bindAigCollection } from "./aig_collection_bindings.js";
import { createAigSourceActions, forwardInputFailure } from "./aig_source_actions.js";
import { restoreAigSources } from "./remote_connection.js";
import { createAigWorkbenchShell } from "../ui/aig_workbench_shell.js";
import { createDomainWorkspace } from "../application/domain_workspace.js";
import { createObjectNavigation } from "../application/object_navigation.js";
import { aigNavigationNames, aigNavigationTarget } from "../domains/aig/navigation.js";
import { createAigCollectionStorage } from "../persistence/aig_collection_storage.js";
import { aigLevelFailureDetails } from "./aig_level_input.js";
import { createGraphvizRuntime } from "../platform/graphviz_runtime.js";
import { renderSvgSceneIntoMount } from "../render/progressiveSvgRenderer.js";
import { createDomainCanvas } from "../ui/domain_canvas_controller.js";
import { renderAigNavigator, renderAigInspector } from "../ui/aig_panels.js";
import { aigControls } from "../ui/aig_controls.js";
import { createObjectRef } from "../contracts/object_ref.js";
import { createAigStructureBridge } from "./aig_structure_bridge.js";
import { createAigInspectionCommands } from "./aig_inspection_commands.js";
import { createAigFocusedController } from "../ui/aig_focused_controller.js";
import { resolveFocusedRootAction } from "./focusedSelection.js";
import { createDomainWorkspaceDiagnostics } from "./domain_workspace_diagnostics.js";
import { aigViewActivity, trackDomainActivity } from "./domain_activity.js";

const presentations = new Map([[aigControls.domainId, { ...aigControls,
  navigator: renderAigNavigator, inspector: renderAigInspector }]]);


export function createDomainWorkbench({ document, windowTarget, registry, documents, sessions, jobs, download, activity,
  setStatus, logProcess, suspendLegacy, clearSearch, importRequests, netlistSearchGraph, canStartAigCollection }) {
  const get = (id) => document.getElementById(id);
  const mount = get("schematicMount");
  const runtime = createGraphvizRuntime();
  const storage = createAigCollectionStorage(() => windowTarget.sessionStorage);
  let workspace = null;
  let source = null;
  let panels = defaultPanels();
  let switchingStyle = false;
  let inputGeneration = 0;
  let selectionRevision = 0;
  let importRequest = null;
  let task;
  const session = () => workspace ? sessions.require(workspace.sessionId) : null;
  const policy = () => session()?.presentationPolicy || {};
  const selectedId = () => session()?.selectedObjectRef?.localId || null;
  const present = () => presentations.get(workspace?.document.domainId);
  const diagnostics = createDomainWorkspaceDiagnostics({ readWorkspace: () => workspace, readSession: session,
    readGraphId: () => collection.active(), setStatus, logProcess });
  const { collection, graphManager, addGraphs } = bindAigCollection({
    document, registry, get, diagnostics, setStatus, importRequests, download, isActive: () => Boolean(workspace),
    canStartAigCollection, readSource: () => source, currentView, persist, beginImport, finishImport, readTask: () => task,
    open, retainGraphs: (list, active) => focused.retainGraphs(list, active)
  });
  const shell = createAigWorkbenchShell({ document, get, mount, readWorkspace: () => workspace,
    readPanels: () => panels, present, readStructure: () => structure.view(), policy, selectedId,
    isSwitchingStyle: () => switchingStyle, changePresentation, changeStyle: value => focused.changeStyle(value),
    syncFocus: () => focused.sync(), panelEvent: data => panelEvent(data), select, persist, clearSearch, setStatus,
    centerObject(id) {
      const edge = workspace.displayQuery.edgeById.get(id);
      const target = workspace.positionedNodes.get(id) || (edge && workspace.positionedNodes.get(edge.target));
      if (target) canvas.keyboardFocus(target, error => diagnostics.failure(error, "navigation",
        "aig.canvas.keyboard", { nodeId:id, recovery:"keep-workspace" }, "warning"));
    },
    reportFocusFailure(error, nodeId) {
      diagnostics.failure(error, "navigation", "aig.canvas.keyboard", { nodeId, recovery: "keep-workspace" }, "warning");
    },
    reportHighlightFailure(error, objectId) {
      diagnostics.failure(error, "render", "aig.selection.highlight", { objectId, recovery:"keep-selection" }, "warning");
    },
    reportListFailure(error, context) {
      const operation = context.group?.startsWith("analysis-") ? "aig.analysis.list" : "aig.panel.list";
      diagnostics.emit("warning", "navigation", "Could not display the AIG list.", {
        ...diagnostics.context(), ...context, operation, code: operation + ".failed",
        viewScopeId: workspace?.analysisScopeLabel,
        recovery: "keep-workspace", error
      });
    } });
  const { renderPanels, switchShell, applyShapeStyles, syncPolicyControls,
    refreshSelectionHighlights, selectionPolicy, inspectorHost } = shell;
  const focused = createAigFocusedController({ get, readWorkspace: () => workspace, readSession: session, select, resolveFocusedRootAction,
    readAnalysisResult: () => structure.resultId(),
    readMapping: () => panels.inspector.mapping,
    readViewport: () => canvas.viewport(),
    readSelectionRevision: () => selectionRevision,
    relayout: (focus, options, operation) => replaceView({ ...options, focus }, operation), setStatus,
    cancelPending() { importRequest?.cancel(); setStatus(`AIG view: ${aigScopeLabel(session())}`); },
    activateRoot: (id) => sessions.update(workspace.sessionId, (s) => ({ activeFocusedRootRef: s.focusedRootRefs.find((ref) => ref.localId === id) }), { invalidateComputation: false }) });
  function currentView() {
    return { normalizationVersion: workspace.document.model.model.normalizationVersion,
      viewport: canvas.viewport(), selectedId: selectedId(), presentationPolicy: policy(),
      focus: focused.snapshot(), panels: structuredClone(panels) };
  }
  function persist(retry = false) {
    if (!workspace || !source) return;
    let failure;
    try {
      if (collection.save(currentView(), storage, { retry: retry === true, onFailure: data => { failure = data; } }) === false) return;
      graphManager.saveState(true);
      diagnostics.saved();
    } catch (error) {
      graphManager.saveState(false);
      diagnostics.saveFailed(error, failure);
    }
  }
  const locate = createObjectNavigation({
    readWorkspace: () => workspace, selectedId, describe: aigNavigationTarget,
    activate(id, bounds, options) {
      if (!options.zoomOnly) commitSelection(workspace.query.getObject(id), options);
      canvas.focus(bounds);
    },
    expand: (ids, id, { mapping, reportToCommand }) =>
      focused.rootsAction("add", ids, id, false, {}, { mapping, reportToCommand })
  });
  function locateObject(id, options) {
    const result = locate(id, options);
    if (result.code === "OUTSIDE_PATH") setStatus("Outside Show Path · Add as start or end to edit the query.");
    return result;
  }
  function select(id, focus = true, options = {}) {
    if (!workspace) return;
    canvas.finishKeyboard(false);
    const object = workspace.query.getObject(id);
    const boundary = !object && workspace.displayQuery.getObject(id);
    if (boundary) { if (focus) canvas.focus(workspace.positionedNodes.get(id)); setStatus(boundary.description); return; }
    if (focus && object) return locateObject(id, options);
    commitSelection(object, options);
    persist();
  }
  function commitSelection(object, { mapping, refreshDetails = true, preserveAnalysis = false, previousId = selectedId() }) {
    const id = object?.id;
    if (!preserveAnalysis) { selectionRevision++; structure.clearSelection(); }
    if ((object?.id ?? null) !== previousId) {
      panels.inspector = resetAigInspectorPages(panels.inspector);
      panels.analysis.objectRelatedPages = {};
    }
    const selection = object ? createObjectRef({ documentId: workspace.document.documentId,
      unitId: session().unitId, kind: workspace.query.edgeById.has(id) ? "edge" : object.kind, localId: id }) : null;
    sessions.update(workspace.sessionId, () => ({ selectedObjectRef: selection }), { invalidateComputation: false });
    shell.selectMapping(selection?.localId, mapping, preserveAnalysis);
    shell.selectObject(selection?.localId);
    refreshSelectionHighlights();
    if (refreshDetails) renderPanels();
  }
  function focusSelection(id, reportToCommand = false) {
    if (!workspace) return;
    if (id === undefined && structure.resultId()) return structure.locate();
    id ??= selectedId();
    if (id) return locateObject(id, { zoomOnly: true, reportToCommand, mapping: panels.inspector.mapping });
  }
  const canvas = createDomainCanvas({ canvas: get("canvas"), mount,
    readViewport: () => session()?.viewport || { x: 0, y: 0, scale: 1 },
    writeViewport: (value) => { if (workspace) sessions.updateViewport(workspace.sessionId, value); }, select, save: persist });
  const structure = createAigStructureBridge({ activity, jobs, logProcess, mount, readWorkspace: () => workspace,
    readPanelState: () => panels.analysis, readPolicy: policy, renderPanels, positionList: shell.positionList, persist,
    onResultView: open => inspectorHost.dispatchEvent(new Event(open ? "analysis-open" : "analysis-return")),
    onResultCommand: () => { selectionRevision++; },
    isAnalysisVisible: () => panels.navigator.tab === "analysis" || Boolean(panels.analysis.selectedId) || panels.inspector.tab === "analysis",
    focus: (bounds) => canvas.focus(bounds), onSelectionChange: () => refreshSelectionHighlights() });
  const panelEvent = createAigPanelActions({
    readWorkspace: () => workspace, readPanels: () => panels, readFanoutThreshold: () => policy().fanoutThreshold,
    readClipboard: () => windowTarget.navigator?.clipboard, structureAction: data => structure.action(data),
    renderPanels, positionList: shell.positionList, persist, select, selectedId, setStatus, diagnostics
  });
  const useCase = createDomainWorkspace({ documents, sessions, jobs, registry, layout: runtime,
    async onCommit(next, restore, isCurrent, progress) {
      const candidateMount = document.createElement("div");
      const empty = aigEmptyView(next);
      if (empty) {
        renderAigEmptyView(candidateMount, empty, {
          showPath: () => focused.commands.clearFocusedRoots(),
          edit: () => document.dispatchEvent(new windowTarget.CustomEvent("workbench-open-path", { detail: { focusSearch: true } })),
          roots: () => get("searchInput").focus()
        });
      } else {
        const result = await renderSvgSceneIntoMount(candidateMount, next.scene, { isCurrent, signal: progress.signal,
          onProgress: ({ rendered, total }) => progress.update?.({ phase: "render.svg", detail: "Rendering SVG", completed: rendered, total }) });
        if (result.cancelled) return false;
      }
      if (!isCurrent()) return false;
      return commitAigView({ next, restore, candidateMount, empty, previous: { workspace, panels, source },
        install(value) { ({ workspace, panels, source } = value); },
        get, mount, sessions, shell, canvas, focused, structure, selectionRevision,
        selectedId, policy, select, currentView, collection, suspendLegacy, diagnostics });
    } });
  function beginImport(request = importRequests.begin(), options) {
    if (!request.isCurrent() || request === importRequest) return request;
    importRequest = request;
    get("cancelDomainImportButton").hidden = false;
    request.signal.addEventListener("abort", abortImport, { once: true });
    task = trackDomainActivity(activity, request, { context: diagnostics.context(), ...options });
    return request;
  }
  function abortImport() {
    importRequest = null;
    inputGeneration += 1;
    switchingStyle = false;
    syncPolicyControls();
    get("cancelDomainImportButton").hidden = true;
  }
  function finishImport(request) {
    if (importRequest !== request) return;
    request.signal.removeEventListener("abort", abortImport);
    importRequest = null;
    get("cancelDomainImportButton").hidden = true;
    task.finish();
  }
  function budgetNotice(result, operation, previousScope) {
    if (!result.truncated) return "";
    if (previousScope !== result.analysisScopeLabel) diagnostics.emit("warning", "graph", "Focused budget reached", {
      ...diagnostics.context(), operation, code: "aig.focused.partial", hiddenEndpointCount: result.hiddenEndpointCount,
      roots: focused.snapshot().focusedRootNodeIds });
    return " · Focused budget reached";
  }
  async function open(domainId, input, restore = null, request = beginImport(), forwardFailure) {
    if (!request.isCurrent()) return null;
    const ticket = ++inputGeneration;
    let candidateContext = { domainId };
    setStatus(`Opening ${input.name}…`);
    try {
      if (!restore?.source && !restore?.focus && !restore?.graphId && get("aigSearchFirstInput").checked) {
        restore = { ...restore, focus: { viewMode: "search-first" } };
      }
      if (restore?.levelUpdate) collection.checkReplacement(input);
      restore = { ...restore, geometryIdentity: collection.geometryIdentity(restore?.graphId, request) };
      const result = await useCase.open(domainId, input, restore, (value) => { candidateContext = value; },
        restore?.levelUpdate ? workspace.document : null, task);
      if (!result || ticket !== inputGeneration) return null;
      source = { ...input, format:result.document.model.format };
      collection.commit(source, restore?.graphId, request);
      if (!restore?.graphId) graphManager.recovery([], false);
      persist();
      const restoredSelectionMissing = restore?.selectedId && !result.query.getObject(restore.selectedId);
      const partial = budgetNotice(result, "aig.focused.restore");
      const summary = result.searchFirst ? `${result.query.nodeById.size} nodes indexed · Search-first` : `${result.geometry.nodes.length} nodes · Graphviz`;
      const levels = result.document.model.levelFile;
      const levelSummary = levels ? ` · ${levels.name} (${levels.pointCount} level points)` : "";
      setStatus(`Loaded ${input.name} · ${summary}${levelSummary}${partial}${restoredSelectionMissing ? " · Source object no longer present; selection cleared." : ""}`);
      diagnostics.emit("info", "import", `Loaded ${input.name}`, { domainId, provider: runtime.version,
        ...(levels ? { ...diagnostics.context(), graphId: collection.active(), operation: "aig.level.import",
          fileName: levels.name, pointCount: levels.pointCount } : {}) });
      const mappingWarnings = result.document.model.model.mappingWarnings;
      if (mappingWarnings) diagnostics.emit("warning", "import", "Some BLIF name mappings need attention",
        { ...mappingWarnings, ...diagnostics.context(), operation: "blif.names.bind", code: "blif.mapping-warnings", fileName: input.name });
      if (restore?.pathSourceMismatch) diagnostics.emit("warning", "persistence", "Source changed; saved Show Path endpoints cleared", {
        ...diagnostics.context(), operation: "show-path.restore", code: "show-path.source-mismatch" });
      const restoredRoots = restore?.focus?.focusedRootNodeIds;
      if (Array.isArray(restoredRoots) && restoredRoots.length !== session().focusedRootRefs.length) {
        diagnostics.emit("warning", "persistence", "Some saved Focused roots could not be restored", { ...diagnostics.context(),
          operation: "aig.focused.restore", code: "aig.focused.stale-roots", requestedCount: restoredRoots.length,
          restoredCount: session().focusedRootRefs.length, fileName: input.name });
      }
      return result;
    } catch (error) {
      const details = { fileName: input.name, graphId: restore?.graphId, retainedPreviousView: Boolean(workspace),
        previousDocumentId: workspace?.document.documentId };
      if (restore?.removedLevel) Object.assign(details, { operation: "aig.level.remove", levelFileName: restore.removedLevel,
        recovery: "retained-previous-levels" });
      if (input.levelFile) Object.assign(details, aigLevelFailureDetails(input, error, candidateContext), { graphId: restore?.graphId });
      if (ticket === inputGeneration && request.isCurrent() && restore?.graphId && !restore.levelUpdate &&
          restore.focus?.showPath && error?.code?.startsWith("show-path.")) {
        diagnostics.failure(error, "persistence", "show-path.restore", { ...details, code: error.code }, "warning", candidateContext);
        return open(domainId, input, { ...restore, focus: { ...restore.focus, showPath: null } }, request);
      }
      if (forwardFailure) {
        forwardInputFailure(forwardFailure, { ...candidateContext, ...details });
        throw error;
      }
      if (ticket === inputGeneration) diagnostics.failure(error, restore?.source ? "persistence" : "import",
        restore?.source ? "aig.workspace.restore" : "aig.import", details, "error", candidateContext);
      return null;
    }
    finally { if (ticket === inputGeneration) finishImport(request); }
  }
  function leave() {
    importRequest?.cancel();
    inputGeneration += 1;
    canvas.stop();
    structure.dispose();
    useCase.leave();
    if (workspace) switchShell(false);
    workspace = null;
    source = null;
    shell.clearObjects();
    collection.clear();
    get("cancelDomainImportButton").hidden = true;
    try { storage.clear(); } catch (error) { diagnostics.failure(error, "persistence", "aig.workspace.clear", {}, "warning"); }
  }
  function changePresentation(field, value, reportToCommand = false) {
    const before = policy();
    const next = workspace.feature.normalizePresentation({ ...before, [field]: value });
    if (field === "critical" || field === "fanout" || field === "fanoutThreshold") {
      try {
        applyShapeStyles(before, next);
      } catch (error) {
        // Leave the session and archive unchanged. Repaint only the affected
        // IDs in case a DOM write failed partway through the update.
        let rollbackError;
        try { applyShapeStyles(next, before); } catch (cause) { rollbackError = cause; }
        syncPolicyControls();
        if (reportToCommand) throw error;
        diagnostics.failure(error, "render", "aig.overlay.update", {
          field, value: next[field], recovery: rollbackError ? "partial-repaint" : "restored-overlay", rollbackError
        });
        return;
      }
    }
    sessions.update(workspace.sessionId, () => ({ presentationPolicy: next }), { invalidateComputation: false });
    if (field === "structureLabels" || field === "structureDim") structure.refresh();
    else {
      syncPolicyControls();
      if (field === "connectionHighlight") refreshSelectionHighlights();
      if (before.fanoutThreshold !== next.fanoutThreshold) renderPanels();
    }
    persist();
  }

  async function replaceView(options, operation) {
    const savedSource = source;
    const previousPartialScope = workspace.truncated ? workspace.analysisScopeLabel : null;
    let candidateContext = {};
    const restore = { ...options, panels, restoreSelection: options.selectedId !== undefined || Boolean(options.history),
      presentationPolicy: workspace.feature.normalizePresentation(options.presentationPolicy || policy()) };
    const viewStyle = restore.presentationPolicy.viewStyle;
    const label = operation === "aig.style.layout" ? (viewStyle === "abc" ? "Logic View" : "Standard") : aigScopeLabel(restore.focus);
    const request = beginImport(undefined, aigViewActivity(operation, label));
    if (!request.isCurrent()) return null;
    const ticket = ++inputGeneration;
    switchingStyle = true;
    syncPolicyControls();
    shell.setPendingStyle(viewStyle);
    setStatus(`Switching AIG view to ${label}…`);
    try {
      const result = await useCase.relayout(restore, (value) => { candidateContext = value; }, task);
      if (!result || !request.isCurrent() || ticket !== inputGeneration) return null;
      source = savedSource;
      if (!restore.viewport) {
        canvas.fit();
        if (restore.selectedId && selectedId()) canvas.focus(aigNavigationTarget(workspace, selectedId()).bounds);
      }
      persist();
      setStatus(`AIG view: ${label}${budgetNotice(result, operation, previousPartialScope)}`);
      return result;
    } catch (error) {
      if (ticket === inputGeneration && operation === "show-path.apply") {
        const failure = error instanceof Error ? error : new Error(String(error), { cause: error });
        throw Object.assign(failure, { pathContext: { ...candidateContext, ...failure.pathContext } });
      }
      if (ticket === inputGeneration) diagnostics.failure(error, "layout", operation, { roots: restore.focus.focusedRootNodeIds,
        faninDepth: restore.focus.faninDepth, fanoutDepth: restore.focus.fanoutDepth, retainedPreviousView: true,
        previousScope: workspace.analysisScopeLabel }, "error", candidateContext);
      if (options.reportToCommand && ticket === inputGeneration) throw error;
      return null;
    } finally {
      if (ticket === inputGeneration) {
        switchingStyle = false;
        syncPolicyControls();
        finishImport(request);
      }
    }
  }
  function cancelImport() {
    const active = Boolean(importRequest?.isCurrent());
    if (!active) return { cancelled: false };
    const operation = switchingStyle ? "Layout" : "Import";
    importRequest?.cancel(); setStatus(`${operation} cancelled; previous view retained.`);
    return {cancelled:active};
  }
  get("cancelDomainImportButton").addEventListener("click", cancelImport);
  windowTarget.addEventListener("beforeunload", persist);
  return Object.freeze({
    open, cancelImport,
    resourceUsage:() => registry.require("aig").resourceUsage(),
    runInspectionCommand:createAigInspectionCommands({read:() => workspace, readPanels:() => panels, readGraphId:collection.active, selectedId, policy, positionList: shell.positionList,
      changePresentation:(field, value) => changePresentation(field, value, true),
      changeStyle:focused.changeStyle, panelEvent, structure, renderPanels, syncControls:syncPolicyControls, persist}),
    graphs: { add: addGraphs, list: collection.list, chooseDrop: graphManager.chooseDrop,
      select: (id) => collection.switchTo(id, importRequests.begin()) },
    navigation: {
      read: () => workspace && ({ ...focused.snapshot(), selectedId:selectedId(), mapping:panels.inspector.mapping,
        analysisResultId:structure.resultId(), documentId:workspace.document.documentId,
        sourceRevision:workspace.document.sourceRevision, graphId:collection.active(), viewport:canvas.viewport(), mount }),
      object: id => workspace?.query.getObject(id),
      named: (name, field) => aigNavigationNames(workspace.document.model.model, name, field),
      connections: (id, options) => workspace?.query.connections(id, options),
      select: (id, focus, mapping) => select(id, focus, { reportToCommand: true, mapping }),
      zoom: id => focusSelection(id, true), roots:focused.rootsAction, canNavigate:focused.canNavigate,
      analysis: id => ({critical:workspace.query.criticalNodes.has(id) || workspace.query.criticalEdges.has(id)}),
      depth(fanin, fanout) {
        get("faninDepthInput").value = String(fanin);
        get("fanoutDepthInput").value = String(fanout);
        return focused.commands.scheduleFocusedDepthChange({ reportToCommand: true });
      }
    },
    ...createAigSourceActions({ windowTarget, storage, collection, open, beginImport, finishImport, readTask: () => task, restoreAigSources, diagnostics,
      showRecovery: graphManager.recovery,
      isActive: () => Boolean(workspace), readSource: () => source, currentView, addGraphs, setStatus }),
    ...createDomainViewCommands({ readWorkspace: () => workspace, readRequest: () => importRequest,
      readAnalysisSelection: structure.resultId, netlistSearchGraph, canvas, mount, sessions,
      session, persist, collection, leave, focused, select, focusSelection, selectionPolicy, selectedId,
      structure, download, diagnostics, activity })
  });
}

function aigScopeLabel(focus) {
  if (focus.showPath?.enabled) return "Show Path";
  return focus.viewMode === "search-first" ? "Search-first" : focus.viewMode === "focused" ? "Focused" : "Whole";
}
