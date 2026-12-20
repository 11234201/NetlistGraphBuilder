import { normalizeViewDepth } from "../contracts/view_query.js";
import { createViewHistory, createHistoryOperations } from "../foundation/view_history.js";
import { escapeAttr, escapeHtml } from "./html.js";
import { captureFocusedRootsFocus } from "./focused_roots_focus.js";
import { isCanvasShortcutBlocked } from "./focus_shortcut.js";
import { aigDefinitionRef, matchesAigRoot } from "../contracts/aig_identity.js";

const { pushViewHistory, replaceCurrentViewHistory, stepViewHistory } = createHistoryOperations(
  (entry) => ({ ...entry }), (left, right) => JSON.stringify(left) === JSON.stringify(right));

export function createAigFocusedController({ get, readWorkspace, readSession, readSelectionRevision, readAnalysisResult,
  select, relayout, cancelPending, activateRoot, setStatus, resolveFocusedRootAction, readMapping, readViewport }) {
  let history = createViewHistory();
  const histories = new Map();
  let activeGraph = null;
  let rootListKey = null;
  let rootPreview = "";
  let pending = null;
  const selectedNode = () => readAnalysisResult() ? null : readSession().selectedObjectRef?.localId;
  function snapshot() {
    const session = readSession();
    return { ...(session.layoutPolicy?.deferWholeLayout ? { deferWholeLayout: true } : {}), showPath: session.showPath, viewMode: session.viewMode, focusedRootNodeIds: session.focusedRootRefs.map((ref) => ref.localId),
      activeFocusedRootNodeId: session.activeFocusedRootRef?.localId || null, faninDepth: session.faninDepth,
      fanoutDepth: session.fanoutDepth };
  }
  function entry() {
    const session = readSession();
    return { ...snapshot(), selectedNodeId: session.selectedObjectRef?.localId, transform: readViewport?.() ?? session.viewport,
      presentationPolicy: session.presentationPolicy, mapping: readMapping?.() };
  }
  function reset(graphId) {
    if (activeGraph) histories.set(activeGraph, history);
    activeGraph = graphId;
    history = histories.get(graphId) || pushViewHistory(createViewHistory(), entry());
    pending = null;
    get("focusedRootsFilter").value = "";
    rootListKey = null;
  }
  function retainGraphs(graphs, activeId) {
    const ids = new Set(graphs.map(graph => graph.id));
    for (const id of histories.keys()) if (!ids.has(id)) histories.delete(id);
    activeGraph = activeId;
    if (!activeId) history = createViewHistory();
  }
  function sync() {
    const ws = readWorkspace();
    if (!ws) return;
    const state = snapshot(), roots = state.focusedRootNodeIds;
    const focused = state.viewMode === "focused";
    const selection = selectedNode();
    get("wholeViewButton").classList.toggle("is-active", state.viewMode === "whole");
    get("focusedViewButton").classList.toggle("is-active", focused);
    get("focusedViewButton").disabled = !focused && !ws.query.nodeById.has(selection);
    get("focusedViewButton").title = get("focusedViewButton").disabled ? "Select an AIG node to open Focused view" : "Open Focused view";
    get("wholeViewButton").disabled = false;
    get("focusedToolbar").hidden = !focused;
    get("faninDepthInput").disabled = !focused;
    get("fanoutDepthInput").disabled = !focused;
    get("faninDepthInput").value = pending?.focus.faninDepth ?? state.faninDepth;
    get("fanoutDepthInput").value = pending?.focus.fanoutDepth ?? state.fanoutDepth;
    get("focusedRootCount").textContent = String(roots.length);
    get("setFocusedRootButton").disabled = !ws.query.nodeById.has(selection);
    get("addFocusedRootButton").disabled = !ws.query.nodeById.has(selection) || roots.includes(selection);
    get("removeFocusedRootButton").disabled = !roots.includes(selection);
    get("clearFocusedRootsButton").disabled = !roots.length;
    const timeline = pending?.options.history || history;
    get("moduleBackButton").disabled = timeline.index <= 0;
    get("moduleForwardButton").disabled = timeline.index >= timeline.entries.length - 1;
    const filter = get("focusedRootsFilter").value.trim().toLowerCase();
    const key = JSON.stringify([ws.document.documentId, roots, state.activeFocusedRootNodeId, filter]);
    if (key === rootListKey) return;
    rootListKey = key;
    const list = get("focusedRootsList");
    const restoreFocus = captureFocusedRootsFocus(list);
    const nodes = roots.map(id => ws.query.nodeById.get(id));
    const counts = new Map();
    for (const node of nodes) counts.set(node.label, (counts.get(node.label) || 0) + 1);
    rootPreview = "";
    const chips = nodes.map((node) => {
      const { id } = node;
      const matches = matchesAigRoot(node, filter);
      const active = id === state.activeFocusedRootNodeId;
      if (!matches && !active) return "";
      const definition = aigDefinitionRef(node)?.id || node.label || id;
      const label = counts.get(node.label) > 1 ? `${definition} · ${node.kind} · ${id}` : node.label || id;
      if (active) rootPreview = matches ? label : `${label} · hidden by filter`;
      if (!matches) return "";
      return `<span class="focused-root-chip${active ? " is-active" : ""}"><button type="button" class="focused-root-activate" title="${escapeAttr(definition)}" data-focused-root-activate="${escapeAttr(id)}" aria-pressed="${active}"><span>${escapeHtml(label)}</span></button><button type="button" data-focused-root-remove="${escapeAttr(id)}" aria-label="Remove ${escapeAttr(label)} from Focused roots">×</button></span>`;
    }).join("");
    list.innerHTML = chips || (roots.length ? "No matching roots" : "No roots");
    restoreFocus();
  }
  async function apply(next, options = {}, operation = "aig.focused.layout") {
    const before = entry();
    const remember = operation !== "aig.style.layout" || composable()?.remember;
    const request = { focus: next, remember, operation, options: { presentationPolicy: pending?.options.presentationPolicy,
      selectionRevision: readSelectionRevision(), ...options } };
    pending = request;
    if (options.history) sync();
    try {
      const result = await relayout(next, request.options, operation);
      if (result && request === pending && remember) {
        const checkpoint = replaceCurrentViewHistory(history, before);
        history = options.history || pushViewHistory(checkpoint, entry());
      }
      return result;
    } finally {
      if (request === pending) { pending = null; sync(); }
    }
  }
  // A path belongs to its Apply request. A replacement view may inherit
  // pending roots and style, but never an uncommitted path or its clear.
  function composable() {
    return pending?.operation === "show-path.apply" ? null : pending;
  }
  function rootsAction(type, ids, selectedId, requestWhole = false, depths = {}, options = {}) {
    const state = composable()?.focus || snapshot();
    let root = { rootNodeIds: state.focusedRootNodeIds, activeRootNodeId: state.activeFocusedRootNodeId };
    for (const [index, id] of ids.entries()) {
      if (id && !readWorkspace().query.nodeById.has(id)) return;
      root = resolveFocusedRootAction(root, { type:type === "replace" ? (index ? "add" : "set") : type, nodeId:id });
      if (root.rejected) { setStatus("Focused root limit reached. Remove a root before adding another."); return; }
    }
    const changed = Object.keys(depths).some(key => depths[key] !== state[key]) ||
      JSON.stringify(root.rootNodeIds) !== JSON.stringify(state.focusedRootNodeIds);
    if (!changed && !pending && !(requestWhole && state.deferWholeLayout)) {
      const before = entry();
      const activated = root.activeRootNodeId !== state.activeFocusedRootNodeId;
      if (activated) activateRoot(root.activeRootNodeId);
      if (selectedId) select(selectedId, true, options);
      if (activated) history = pushViewHistory(replaceCurrentViewHistory(history, before), entry());
      sync(); return;
    }
    const deferWholeLayout = Boolean(state.deferWholeLayout && !requestWhole);
    const next = { ...state, ...depths, deferWholeLayout, viewMode: root.rootNodeIds.length ? "focused" : deferWholeLayout ? "search-first" : "whole",
      focusedRootNodeIds: root.rootNodeIds, activeFocusedRootNodeId: root.activeRootNodeId };
    if (pending && sameFocus(next, snapshot()) && !hasPendingStyle()) {
      pending = null; cancelPending(); if (selectedId) select(selectedId, true, options); sync(); return;
    }
    return apply(next, { selectedId, ...options }, requestWhole ? "aig.whole.layout" : "aig.focused.layout");
  }
  function selectedAction(type, options) {
    const id = selectedNode();
    if (id) return rootsAction(type, [id], type === "remove" ? undefined : id, false, {}, { mapping: readMapping?.(), ...options });
  }
  function navigate(delta, options) {
    const saved = pending?.options.history || replaceCurrentViewHistory(history, entry());
    const result = stepViewHistory(saved, delta);
    if (result.entry) return apply(result.entry, { history: result.history, selectedId: result.entry.selectedNodeId ?? null,
      viewport: result.entry.transform, presentationPolicy: result.entry.presentationPolicy, mapping: result.entry.mapping, ...options });
  }
  function hasPendingStyle() {
    const style = pending?.options.presentationPolicy?.viewStyle;
    return style !== undefined && style !== readSession().presentationPolicy.viewStyle;
  }
  function changeStyle(viewStyle, reportToCommand = false) {
    const current = readSession().presentationPolicy;
    const requested = pending?.options.presentationPolicy || current;
    if (viewStyle === requested.viewStyle) return;
    if (pending && viewStyle === current.viewStyle && sameFocus(pending.focus, snapshot()) && !pending.options.history) {
      pending = null; cancelPending(); sync(); return;
    }
    const previous = composable();
    return apply(previous?.focus || snapshot(), { ...previous?.options, reportToCommand,
      presentationPolicy: { ...requested, viewStyle } }, "aig.style.layout");
  }
  function shortcut(event) {
    if (isCanvasShortcutBlocked(event)) return;
    const key = event.key.toLowerCase();
    const direction = event.altKey && !event.ctrlKey && !event.metaKey
      ? ({ arrowleft: -1, arrowright: 1 })[key]
      : !event.altKey && (event.ctrlKey || event.metaKey) && (key === "z" || key === "y")
        ? (key === "z" && !event.shiftKey ? -1 : 1) : null;
    if (direction) { event.preventDefault(); navigate(direction); }
  }
  const commands = {
    setViewMode(mode, options) {
      if (mode === "whole") return rootsAction("clear", [null], undefined, true, {}, options);
      if (pending?.focus.viewMode === "whole" && readSession().viewMode === "focused") {
        if (hasPendingStyle()) return apply(snapshot(), options);
        pending = null; cancelPending(); sync(); return;
      }
      if ((pending?.focus.viewMode || readSession().viewMode) !== "focused") return selectedAction("set", options);
    },
    setSelectedAsFocusedRoot: () => selectedAction("set"),
    addSelectedAsFocusedRoot: () => selectedAction("add"),
    removeSelectedFromFocusedRoots: () => selectedAction("remove"),
    clearFocusedRoots: ({ reportToCommand } = {}) => rootsAction("clear", [null], undefined, false, {}, { reportToCommand }),
    addSearchResultToFocus: (result) => readWorkspace().path && !readWorkspace().path.nodeIds.has(result.id)
      ? setStatus("Outside Show Path · Add as start or end to edit the query.")
      : rootsAction("add", [result.id], result.id, false, {}, { mapping: result.bindings?.[0] }),
    handleFocusedRootListClick(event) {
      const item = event.target.closest("[data-focused-root-activate], [data-focused-root-remove]");
      if (item?.dataset.focusedRootRemove) return rootsAction("remove", [item.dataset.focusedRootRemove]);
      const id = item?.dataset.focusedRootActivate;
      if (id) return rootsAction("activate", [id], id);
    },
    handleFocusedRootsFilter: sync,
    scheduleFocusedDepthChange({ reportToCommand } = {}) {
      const state = composable()?.focus || snapshot();
      const faninDepth = normalizeViewDepth(get("faninDepthInput").valueAsNumber || 0);
      const fanoutDepth = normalizeViewDepth(get("fanoutDepthInput").valueAsNumber || 0);
      if (faninDepth !== state.faninDepth || fanoutDepth !== state.fanoutDepth) return apply({ ...state, faninDepth, fanoutDepth }, { reportToCommand });
    },
    navigateViewHistory: navigate,
    handleViewHistoryShortcut: shortcut
  };
  return { commands, reset, retainGraphs, sync, snapshot, changeStyle, rootsAction, selectedMapping: readMapping,
    get rootPreview() { return rootPreview; },
    canNavigate(delta) { return Boolean(stepViewHistory(pending?.options.history || history, delta).entry); },
    changePath: (showPath) => apply({ ...(pending?.focus || snapshot()), showPath }, {}, "show-path.apply") };
}

function sameFocus(left, right) {
  return Boolean(left.deferWholeLayout) === Boolean(right.deferWholeLayout) && JSON.stringify(left.showPath) === JSON.stringify(right.showPath) && left.viewMode === right.viewMode && left.activeFocusedRootNodeId === right.activeFocusedRootNodeId &&
    left.faninDepth === right.faninDepth && left.fanoutDepth === right.fanoutDepth &&
    left.focusedRootNodeIds.length === right.focusedRootNodeIds.length &&
    left.focusedRootNodeIds.every((id, index) => id === right.focusedRootNodeIds[index]);
}
