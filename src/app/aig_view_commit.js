import { normalizePanels } from "./aig_panel_state.js";
import { cancelSchematicRender } from "../render/progressiveSvgRenderer.js";

// The application still owns the old session until this synchronous handoff
// succeeds. A failed DOM mount must release every reference to the candidate
// before the application closes its session.
export function commitAigView({ next, restore, candidateMount, empty, previous, install,
  get, mount, sessions, shell, canvas, focused, structure, selectionRevision,
  selectedId, policy, select, currentView, collection, suspendLegacy, diagnostics }) {
  const { workspace, panels } = previous;
  const sameDocument = workspace?.document === next.document;
  const updatingLevels = Boolean(restore?.levelUpdate);
  const livePolicy = updatingLevels && policy();
  const policyChanged = livePolicy && Object.entries(livePolicy).some(([key, value]) => value !== restore.presentationPolicy[key]);
  const sameGraph = sameDocument || updatingLevels;
  const keepCurrentSelection = sameGraph && (!restore?.restoreSelection || restore.selectionRevision !== selectionRevision);
  const previousId = sameGraph ? selectedId() : restore?.selectedId ?? null;
  const nextSelectedId = keepCurrentSelection ? previousId : restore?.selectedId;
  const scopeChanged = workspace?.analysisScopeId !== next.analysisScopeId;
  const scopeLabelChanged = workspace?.analysisScopeLabel !== next.analysisScopeLabel;
  const focusedObjectId = mount.ownerDocument.activeElement?.closest("[data-domain-object]")?.dataset.domainObject;
  const scroll = get("navigatorPanel").scrollTop;
  const viewport = workspace && canvas.viewport();
  if (updatingLevels) sessions.updateViewport(next.sessionId, viewport);
  if (policyChanged) sessions.update(next.sessionId, () => ({ presentationPolicy: livePolicy }), { invalidateComputation: false });
  let invalid;
  const nextPanels = normalizePanels(sameGraph ? panels : restore?.panels, {
    resetCi: updatingLevels, onInvalid: warning => { invalid = warning; }
  });
  if (sameGraph && (scopeChanged || (!keepCurrentSelection && restore?.restoreSelection))) nextPanels.analysis.selectedId = null;
  if (sameGraph && scopeChanged) {
    nextPanels.analysis.objectRelatedPages = {};
    nextPanels.analysis.page = 0;
    nextPanels.analysis.otherPage = 0;
  }
  next.presentation = { ...next, document: next.document.model };
  next.positionedNodes = new Map(next.geometry.nodes.map(node => [node.id, node]));
  const selectionQuery = restore?.graphId || (keepCurrentSelection && !scopeChanged) ? next.query : next.displayQuery;
  const restoredId = selectionQuery.getObject(nextSelectedId) ? nextSelectedId : null;
  const refreshDetails = !sameDocument || scopeChanged || scopeLabelChanged || restore?.restoreSelection || restoredId !== nextSelectedId;
  const priorChildren = [...mount.childNodes];
  const exportButton = get("exportSvgButton");
  const disabled = exportButton.disabled, hidden = mount.hidden;
  // Preserve an already painted wheel/pan preview before leaving the graph.
  if (!sameGraph && workspace && restore?.graphId) collection.remember(currentView());
  let installed = false;
  try {
    canvas.stop();
    mount.replaceChildren(...candidateMount.childNodes);
    const objectElements = shell.indexObjects();
    if (workspace && !sameGraph) shell.switchShell(false);
    install({ workspace: next, panels: nextPanels, source: null });
    installed = true;
    if (updatingLevels) shell.resetCi();
    if (!sameGraph) shell.switchShell(true);
    exportButton.disabled = Boolean(empty);
    canvas.apply();
    if (policyChanged) shell.applyShapeStyles(restore.presentationPolicy, livePolicy);
    structure.attach(next, objectElements);
    // Preserve live panel inputs on relayout, including IME composition.
    select(restoredId, false, { refreshDetails, preserveAnalysis: true, previousId,
      mapping: keepCurrentSelection ? undefined : restore?.mapping });
    shell.syncPolicyControls();
    if (sameGraph && focusedObjectId) objectElements.get(focusedObjectId)?.focus({ preventScroll: true });
    get("navigatorPanel").scrollTop = sameGraph ? scroll : 0;
    if (!sameGraph) focused.reset(restore?.graphId);
    focused.sync();
    suspendLegacy();
    for (const id of ["schematicMount", "leftSchematicMount", "rightSchematicMount"]) cancelSchematicRender(get(id));
  } catch (error) {
    install(previous);
    try {
      mount.replaceChildren(...priorChildren);
      if (installed && !sameGraph) {
        shell.switchShell(false);
        if (workspace) shell.switchShell(true);
      }
      mount.hidden = hidden;
      exportButton.disabled = disabled;
      if (workspace) {
        const objects = shell.indexObjects({ restoring: true });
        canvas.preview(viewport);
        if (installed) structure.attach(workspace, objects);
        shell.selectMapping(selectedId(), panels.inspector.mapping, true);
        shell.selectObject(selectedId());
        shell.refreshSelectionHighlights();
        shell.renderPanels();
        shell.syncPolicyControls();
        focused.sync();
        objects.get(focusedObjectId)?.focus({ preventScroll: true });
        get("navigatorPanel").scrollTop = scroll;
      } else {
        shell.clearObjects();
        if (installed) structure.dispose();
      }
    } catch (rollback) {
      diagnostics.emit("warning", "render", "Could not fully restore the previous AIG display", {
        operation: "aig.view.rollback", code: "aig.view.rollback-failed", error: rollback,
        documentId: workspace?.document.documentId, sessionId: workspace?.sessionId
      });
    }
    throw error;
  }
  if (invalid && !sameGraph) diagnostics.emit("warning", "persistence", "Invalid AIG panel preferences were reset", {
    ...diagnostics.context(), operation: "aig.panels.restore", code: "aig.panels.invalid",
    graphId: restore?.graphId, ...invalid, recovery: "reset-invalid-fields"
  });
  return true;
}
