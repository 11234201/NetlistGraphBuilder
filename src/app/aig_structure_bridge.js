import { createWorkspaceAnalysis } from "../application/workspace_analysis.js";
import { createAigStructureCanvas } from "../ui/aig_structure_canvas.js";
import { serializeSvgPrimitive } from "../render/svg_scene_renderer.js";
import { aigDetailSection, aigResultList, revealAigStructureSelection } from "../ui/aig_structure_panels.js";

const pageIndex = value => Math.max(0, Math.floor(Number(value) || 0));

export function createAigStructureBridge({ activity, jobs, logProcess, mount, readWorkspace, readPanelState, readPolicy,
  renderPanels, persist, focus, onSelectionChange = () => {}, onResultCommand = () => {}, onResultView = () => {},
  isAnalysisVisible = () => true }) {
  let query = null, lastData = null, attaching = false, clearing = false;
  let nodeRoles = null, presentationFailure = null;
  const canvas = createAigStructureCanvas({ mount, serialize: serializeSvgPrimitive,
    readBaseEdgeStyle(id) {
      const workspace = readWorkspace();
      return workspace.feature.edgeStyle(workspace, (workspace.displayQuery || workspace.query).edgeById.get(id), readPolicy());
    } });
  const analysis = createWorkspaceAnalysis({ activity, jobs, logProcess, schedule: (callback) => requestAnimationFrame(() => setTimeout(callback, 0)), onChange(state) {
    const workspace = readWorkspace();
    if (!workspace) return;
    if (state.data !== lastData) {
      lastData = state.data;
      query = state.data ? workspace.feature.queryAnalysis?.(state.data) : null;
    }
    const panel = readPanelState();
    if (panel.selectedId && (state.status === "cancelled" || state.status === "error" || (state.data && !query?.get(panel.selectedId)))) {
      panel.selectedId = null;
    }
    // detail() publishes the initial state synchronously, including cache hits
    // and resetting the previous detail. Render that state only once.
    if (query?.get(panel.selectedId)?.category === "reconvergence" && state.detailStatus === "idle" && ["complete", "partial"].includes(state.status)) {
      requestDetail();
      return;
    }
    if (attaching || (state.status === "running" && state.progress)) return;
    refresh();
    if (clearing) return;
    onSelectionChange();
    if (panel.selectedId || isAnalysisVisible()) renderPanels();
  } });
  // The saved result is a restore hint until this scope has resolved it.
  function resultId() { return query?.get(readPanelState().selectedId)?.id ?? null; }
  function view() {
    const state = analysis.read();
    return { ...readPanelState(), ...state, query, selectedId: resultId(),
      status: readWorkspace()?.searchFirst ? "unavailable" : state.status };
  }
  function reportPresentation(workspace, error, message, details) {
    const { document, analysisScopeLabel, sessionId } = workspace;
    try {
      logProcess?.("error", "graph", message, {
        error, sessionId, domainId: document.domainId, documentId: document.documentId, documentRevision: document.sourceRevision,
        viewScopeId: analysisScopeLabel, recovery: "keep-workspace", ...details
      });
    } catch { /* Diagnostics cannot invalidate a committed result. */ }
  }
  function refresh() {
    const workspace = readWorkspace();
    nodeRoles = null;
    if (!workspace?.feature.analysisPresentation || workspace.searchFirst) return;
    const state = view();
    try {
      const presentation = workspace.feature.analysisPresentation(workspace, state, readPolicy());
      nodeRoles = presentation.nodeRoles;
      canvas.update(presentation, (error, nodeId) => reportPresentation(workspace, error, "Could not display AIG block labels", {
        operation: "aig.structure.labels", code: "aig.structure.labels.failed", nodeId
      }));
      presentationFailure = null;
    } catch (error) {
      // The result and detail are still valid when the overlay cannot be drawn.
      if (presentationFailure?.sessionId === workspace.sessionId && presentationFailure?.resultId === state.selectedId) return;
      presentationFailure = { sessionId: workspace.sessionId, resultId: state.selectedId };
      reportPresentation(workspace, error, "Could not highlight AIG structure", {
        operation: "aig.structure.present", code: "aig.structure.presentation.failed", resultId: state.selectedId
      });
    }
  }
  function requestDetail() { const result = query?.get(readPanelState().selectedId); if (result?.category === "reconvergence") analysis.detail(result); }
  function updatePanel(changes) {
    Object.assign(readPanelState(), changes);
    renderPanels();
    persist();
    return true;
  }
  function showDetailSection(section, requestedPage) {
    const panel = readPanelState(), result = query?.get(panel.selectedId);
    if (!result) return false;
    const detail = analysis.read().detail;
    // A restored union can still be loading while the witness list is visible.
    const current = panel.detailSection ?? aigDetailSection(result);
    const next = aigDetailSection(result, section ?? current, detail);
    const detailPages = { ...panel.detailPages, [current]: panel.detailPage };
    const detailPage = pageIndex(requestedPage ?? detailPages[next]);
    delete detailPages[next];
    return updatePanel({ detailSection: next, detailPage, detailPages });
  }
  function showRelatedPage(target, requestedPage) {
    const category = target === "analysis-related-block" ? "block"
      : target === "analysis-related-reconvergence" ? "reconvergence" : null;
    if (!category) return false;
    const key = resultId() ? "resultRelatedPages" : "objectRelatedPages";
    return updatePanel({ [key]: { ...readPanelState()[key], [category]: pageIndex(requestedPage) } });
  }
  function choose(id, fromCommand = false) {
    const result = query?.get(id);
    if (!result) return;
    onResultCommand();
    Object.assign(readPanelState(), revealAigStructureSelection(query, readPanelState(), id));
    const ready = analysis.detail(result.category === "reconvergence" ? result : null, fromCommand);
    persist();
    onResultView(true);
    return ready;
  }
  function clearSelection() {
    if (!readPanelState().selectedId) return false;
    readPanelState().selectedId = null;
    // The caller knows the new object and owns its panel commit.
    clearing = true;
    try { analysis.detail(null); } finally { clearing = false; }
    return true;
  }
  function locate() {
    const selected = query?.get(readPanelState().selectedId), workspace = readWorkspace();
    if (!selected || !workspace || !nodeRoles) return false;
    let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity;
    for (const id of nodeRoles.keys()) {
      const node = workspace.positionedNodes.get(id);
      if (!node) continue;
      x = Math.min(x, node.x); y = Math.min(y, node.y);
      right = Math.max(right, node.x + node.width); bottom = Math.max(bottom, node.y + node.height);
    }
    if (!Number.isFinite(x)) return false;
    focus({ x, y, width: right - x, height: bottom - y });
    return true;
  }
  return Object.freeze({ view, resultId, refresh, choose, locate,
    run:() => analysis.run(true), cancel:analysis.cancel, selectResult:id => choose(id,true),
    attach(workspace, elements) {
      nodeRoles = null;
      presentationFailure = null;
      canvas.bind(elements, workspace.positionedNodes);
      if (workspace.searchFirst) {
        analysis.dispose();
        query = null;
        lastData = null;
        readPanelState().selectedId = null;
        return;
      }
      attaching = true;
      try { analysis.bind(workspace); refresh(); } finally { attaching = false; }
    },
    clearSelection,
    action(data) {
      if (data.aigAnalysisSelect) { choose(data.aigAnalysisSelect); return true; }
      if (data.aigAnalysisCategory) return updatePanel(aigResultList(readPanelState(), data.aigAnalysisCategory,
        data.aigAnalysisType, data.aigAnalysisPage === undefined ? undefined : pageIndex(data.aigAnalysisPage)));
      if (data.aigAnalysisPage !== undefined) return updatePanel({ page: pageIndex(data.aigAnalysisPage) });
      if (data.aigAnalysisRelatedPage !== undefined) return showRelatedPage(data.aigPageTarget, data.aigAnalysisRelatedPage);
      if (data.aigAnalysisSection || data.aigAnalysisDetailPage !== undefined) return showDetailSection(data.aigAnalysisSection, data.aigAnalysisDetailPage);
      if (data.aigAnalysisAction === "clear-filter") return updatePanel({ type: "all", page: 0 });
      if (data.aigAnalysisAction === "reveal") return updatePanel(revealAigStructureSelection(query, readPanelState(), resultId()));
      if (data.aigAnalysisAction === "locate") locate();
      else if (data.aigAnalysisAction === "retry-detail") requestDetail();
      else if (data.aigAnalysisAction === "clear") {
        if (!clearSelection()) return true;
        onResultCommand();
        onSelectionChange();
        renderPanels();
        persist();
        onResultView(false);
      }
      else if (data.aigAnalysisAction === "cancel") analysis.cancel();
      else if (data.aigAnalysisAction === "run") analysis.run();
      else return false;
      return true;
    },
    dispose() {
      analysis.dispose(); canvas.dispose();
      query = null; lastData = null; nodeRoles = null; presentationFailure = null;
    }
  });
}
