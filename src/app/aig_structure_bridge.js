import { createWorkspaceAnalysis } from "../application/workspace_analysis.js";
import { analysisBounds, hasAnalysisResults } from "../ui/analysis_display.js";
import { AIG_PANEL_PAGE_SIZE } from "../ui/aig_panel_display.js";
import { createAigStructureCanvas } from "../ui/aig_structure_canvas.js";
import { serializeSvgPrimitive } from "../render/svg_scene_renderer.js";
import { aigDetailSection, aigResultList, revealAigStructureSelection } from "../ui/aig_structure_panels.js";

const pageIndex = value => Math.max(0, Math.floor(Number(value) || 0));

export function createAigStructureBridge({ activity, jobs, logProcess, mount, readWorkspace, readPanelState, readPolicy,
  renderPanels, persist, focus, onSelectionChange = () => {}, onResultCommand = () => {}, onResultView = () => {},
  positionList, isAnalysisVisible = () => true }) {
  let query = null, attaching = false, clearing = false;
  let nodeRoles = null, presentationFailure = null;
  const canvas = createAigStructureCanvas({ mount, serialize: serializeSvgPrimitive,
    readBaseEdgeStyle(id) {
      const workspace = readWorkspace();
      return workspace.feature.edgeStyle(workspace, (workspace.displayQuery || workspace.query).edgeById.get(id), readPolicy());
    } });
  const analysis = createWorkspaceAnalysis({ activity, jobs, logProcess, schedule: (callback) => requestAnimationFrame(() => setTimeout(callback, 0)), onChange(state) {
    const workspace = readWorkspace();
    if (!workspace) return;
    query = state.data ? workspace.feature.queryAnalysis?.(state.data) : null;
    const panel = readPanelState(), result = selected();
    if (panel.selectedId && !result && (state.data || state.status === "cancelled" || state.status === "error")) panel.selectedId = null;
    // detail() publishes the initial state synchronously, including cache hits
    // and resetting the previous detail. Render that state only once.
    if (result?.category === "reconvergence" && state.detailStatus === "idle" && hasAnalysisResults(state.status)) {
      analysis.detail(result);
      return;
    }
    if (attaching || (state.status === "running" && state.progress)) return;
    refresh();
    if (clearing) return;
    onSelectionChange();
    if (panel.selectedId || isAnalysisVisible()) renderPanels();
  } });
  // The saved result is a restore hint until this scope has resolved it.
  function selected() { return query?.get(readPanelState().selectedId); }
  function resultId() { return selected()?.id ?? null; }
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
  function updatePanel(changes, afterRender) {
    Object.assign(readPanelState(), changes);
    renderPanels();
    afterRender?.();
    persist();
    return true;
  }
  // Domain commands index the complete result set, independent of temporary
  // list filters. Generic ui page requests use the mounted list's own index.
  function positionPage(id, page) {
    if (page !== undefined) positionList?.(id, { index: page * AIG_PANEL_PAGE_SIZE });
  }
  function showDetailSection(section, requestedPage) {
    const panel = readPanelState(), result = selected();
    if (!result) return false;
    const detail = analysis.read().detail;
    // A restored union can still be loading while the witness list is visible.
    const current = panel.detailSection ?? aigDetailSection(result);
    const next = aigDetailSection(result, section ?? current, detail);
    const detailPages = { ...panel.detailPages, [current]: panel.detailPage };
    const detailPage = pageIndex(requestedPage ?? detailPages[next]);
    delete detailPages[next];
    return updatePanel({ detailSection: next, detailPage, detailPages },
      () => positionPage("detail-" + next, requestedPage));
  }
  function choose(id, fromCommand = false, section, page, related = false) {
    const result = query?.get(id);
    if (!result) return;
    onResultCommand();
    const panel = readPanelState();
    Object.assign(panel, revealAigStructureSelection(query, panel, result));
    if (section) Object.assign(panel, { detailSection: section, detailPage: page });
    const ready = analysis.detail(result.category === "reconvergence" ? result : null, fromCommand);
    if (related || fromCommand || section) positionList?.("analysis-" + result.category);
    if (section) positionPage("detail-" + section, page);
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
    const workspace = readWorkspace();
    if (!workspace || !selected() || !nodeRoles) return false;
    const bounds = analysisBounds(nodeRoles.keys(), workspace.positionedNodes);
    if (!bounds) return false;
    focus(bounds);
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
        readPanelState().selectedId = null;
        return;
      }
      attaching = true;
      try { analysis.bind(workspace); refresh(); } finally { attaching = false; }
    },
    clearSelection,
    action({ aigAnalysisSelect, aigRelated, aigAnalysisCategory, aigAnalysisType, aigAnalysisSection, aigAnalysisAction,
      aigPage, aigPageTarget }) {
      const page = aigPage === undefined ? undefined : pageIndex(aigPage);
      if (aigAnalysisSelect) choose(aigAnalysisSelect, false, aigAnalysisSection, page, aigRelated !== undefined);
      else if (aigAnalysisCategory) return updatePanel(aigResultList(readPanelState(), aigAnalysisCategory, aigAnalysisType, page),
        () => positionPage("analysis-" + aigAnalysisCategory, page));
      else if (aigPageTarget === "analysis-results") return updatePanel({ page });
      else if (aigAnalysisSection || aigPageTarget === "analysis-details") return showDetailSection(aigAnalysisSection, page);
      else if (aigPageTarget === "analysis-related-block" || aigPageTarget === "analysis-related-reconvergence") {
        const category = aigPageTarget.slice("analysis-related-".length);
        const key = selected() ? "resultRelatedPages" : "objectRelatedPages";
        return updatePanel({ [key]: { ...readPanelState()[key], [category]: page } });
      }
      else if (aigAnalysisAction === "clear-filter") return updatePanel({ type: "all", page: 0 });
      else if (aigAnalysisAction === "reveal" && selected()) return updatePanel(revealAigStructureSelection(query, readPanelState(), selected()),
        () => positionList?.("analysis-" + readPanelState().category, { focus: true }));
      else if (aigAnalysisAction === "locate") locate();
      else if (aigAnalysisAction === "retry-detail" && selected()?.category === "reconvergence") analysis.detail(selected());
      else if (aigAnalysisAction === "clear") {
        if (!clearSelection()) return true;
        onResultCommand();
        onSelectionChange();
        renderPanels();
        persist();
        onResultView(false);
      }
      else if (aigAnalysisAction === "cancel") analysis.cancel();
      else if (aigAnalysisAction === "run") analysis.run();
      else return false;
      return true;
    },
    dispose() {
      analysis.dispose(); canvas.dispose();
      query = null; nodeRoles = null; presentationFailure = null;
    }
  });
}
