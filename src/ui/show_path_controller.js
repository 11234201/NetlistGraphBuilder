import { normalizeShowPath, PATH_LEVELS_UNAVAILABLE, pathDrawingLimitedOnly, requirePathLevels, SHOW_PATH_POLICY } from "../contracts/show_path.js";
import { escapeHtml } from "./html.js";
import { hasPathDraftChanges } from "./show_path_report.js";
import { formatToolbarSummary, formatPathDraft, renderTimingPaths } from "./show_path_draft.js";
import { createPathReportView } from "./show_path_report_view.js";
import { resolvePathEndpoint, resolveReportRow, resolveTimingPath } from "../search/path_endpoint_search.js";
import { createPathSearch } from "./show_path_search.js";
import { createQueryList } from "./query_list.js";
import { beginPathRequest, createPathDistanceQuery } from "./show_path_activity.js";
import { parseNavigationList } from "../contracts/remote_navigation.js";

export function bindShowPath(panel, { read, log, subscribe, copyText, exportSvg, navigateResult, activity, createPathDraftSession }) {
  const doc = panel.ownerDocument, get = (id) => doc.getElementById(id);
  const navigator = panel.closest?.("#navigatorPanel");
  const editorHidden = () => panel.hidden || navigator?.hidden || navigator?.inert;
  const sidePicker = get("pathSide"), search = get("pathFind"), message = get("pathMessage");
  const acrossHierarchy = get("pathAcrossHierarchy"), timingPathList = get("pathTimingPaths");
  const showPathButton = get("showPathButton"), pathToolbar = get("pathToolbar"), pathToolbarSummary = get("pathToolbarSummary");
  const reportDialog = get("pathReportDialog"), reportMessage = get("pathReportMessage");
  const pathSelection = get("pathSelection"), pathScope = get("pathScope"), pathReport = get("pathReport");
  const pathReportLauncher = get("pathReportLauncher"), pathReportScope = get("pathReportScope");
  const draftHost = get("pathDraft"), pathDraftStatus = get("pathDraftStatus"), pathHierarchyOption = get("pathHierarchyOption");
  const toolbarToggle = pathToolbar?.querySelector?.('[data-path-action="toggle"]');
  const toggle = panel.querySelector('[data-path-action="toggle"]');
  const clearButton = panel.querySelector('[data-path-action="clear"]');
  const cancelButton = panel.querySelector('[data-path-action="cancel"]');
  const drafts = createPathDraftSession(context, activity);
  let current, explicitSide, pending, sourceLevels, timingRows;
  let page = 0, section = "starts", frame = null, lastGraph, selection;
  const sideDrafts = new Map();
  const distances = createPathDistanceQuery();
  let activeSide, lastPath, navigation = 0;
  let dialogRevision = 0;
  const pageSize = SHOW_PATH_POLICY.pageSize;
  function context() { return read(explicitSide); }
  function openPanel(focusSearch = false, opener) {
    const EventCtor = doc.defaultView?.CustomEvent || globalThis.CustomEvent;
    if (EventCtor) doc.dispatchEvent(new EventCtor("workbench-open-path", { detail: { focusSearch, opener } }));
    if (panel.hidden) panel.hidden = false;
    sync(true);
    if (focusSearch) doc.defaultView?.requestAnimationFrame?.(() => search?.focus?.());
  }
  const reportActions = new Set(["select-row", "copy-report", "export", "copy", "locate", "from", "all"]);
  function isCurrentReport(owner, active = context()) {
    return Boolean(owner && owner.scope === active?.scope && owner.path === active?.path && owner.graph === active?.graph);
  }
  function reportFailure(error, operation, owner = current, ownerDraft = drafts.value, reportRevision = dialogRevision) {
    const reportAction = reportActions.has(operation.slice("show-path.".length)) || operation.startsWith("show-path.report-");
    const query = reportAction ? owner?.query : ownerDraft;
    const details = { ...owner?.diagnostic, ...error?.pathContext, operation, code: error?.code || operation + ".failed", error,
      ...(reportAction ? { reportRevision } : {}),
      retainedPreviousView: true, startCount: query?.starts?.length, endCount: query?.ends?.length };
    const text = error?.message || String(error);
    try { log(error?.code === "show-path.budget" ? "warning" : "error", "graph", text, details); } catch {}
    const active = context();
    if (owner?.scope === active?.scope && (!reportAction || reportRevision === dialogRevision && isCurrentReport(owner, active))) {
      message.textContent = text;
      if (reportDialog?.open) {
        if (pathReport.hidden) {
          try { closeReport(); } catch { /* Retain the original report failure. */ }
        } else { reportMessage.hidden = false; reportMessage.textContent = text; }
      }
    }
  }
  function closeReport(restoreFocus = true) {
    distances.cancel();
    dialogRevision++;
    if (reportDialog?.open) reportDialog.close();
    if (restoreFocus) showPathButton?.focus?.({ preventScroll: true });
  }
  function openReport() {
    if (!current?.path || pathReport.hidden) return;
    try {
      if (!reportDialog?.open) { reportDialog?.showModal?.(); dialogRevision++; }
      reportMessage.hidden = true; reportMessage.textContent = "";
      reportDialog?.querySelector?.("[data-path-filter]")?.focus?.({ preventScroll: true });
    } catch (error) { reportFailure(error, "show-path.report-open"); }
  }
  function openPath(event) {
    const opener = event?.isTrusted && event.detail === 0 ? event.target.closest?.("button") : undefined;
    openPanel(false, opener);
    if (current?.path) openReport();
    else search?.focus?.();
  }
  async function locateReportRow(row, owner) {
    if (!isCurrentReport(owner)) return;
    const revision = dialogRevision;
    await owner.locate(row.displayId, row);
    if (isCurrentReport(owner) && revision === dialogRevision) closeReport();
  }
  function sync(force = false, committed = false) {
    current = context();
    const { changed, changedQuery } = drafts.sync(current, pending, committed);
    const graphChanged = lastGraph !== current?.graph;
    const selected = (explicitSide ? read() : current)?.selectedKey;
    if (pathSelection.hidden !== !selected) pathSelection.hidden = !selected;
    selection = selected;
    const enabled = Boolean(current?.query?.enabled);
    if (changed || changedQuery) {
      panel.toggleAttribute("data-enabled", enabled);
      if (showPathButton) {
        showPathButton.toggleAttribute("data-enabled", enabled);
        showPathButton.setAttribute("aria-pressed", String(enabled));
      }
      if (pathToolbar) {
        pathToolbar.hidden = !enabled;
        if (pathToolbarSummary) pathToolbarSummary.textContent = formatToolbarSummary(current);
        if (toolbarToggle) toolbarToggle.textContent = enabled ? "Turn off" : "Turn on";
      }
    }
    if (sidePicker.hidden !== !current?.side) sidePicker.hidden = !current?.side;
    if (!current?.side) explicitSide = undefined;
    else if (sidePicker.value !== current.side) sidePicker.value = current.side;
    if (changed) {
      closeReport(false);
      section = "starts";
      pending?.controller.abort(); pending = null; search.value = ""; message.textContent = "";
    }
    if (changed || changedQuery || lastPath !== current?.path) {
      distances.cancel();
      sourceLevels = null; page = 0; lastPath = current?.path;
      if (section === "levels" && lastPath?.distancesAvailable === false) section = "starts";
    }
    lastGraph = current?.graph;
    if (changed || graphChanged || editorHidden()) lookup.clear();
    if ((editorHidden() && !reportDialog?.open) || !(changed || changedQuery || graphChanged || force || timingChanged())) return;
    pathScope.textContent = current?.label || "Open a design";
    try { candidates(); drawDraft(); drawReport(); }
    catch (error) { reportFailure(error, "show-path.inspect"); }
  }
  function schedule() {
    if (frame != null) return;
    frame = doc.defaultView.requestAnimationFrame(() => { frame = null; sync(); });
  }
  const button = (label, action, index) => `<button type="button" data-path-action="${action}" data-index="${index}"${action.startsWith("tab-") ? ` aria-pressed="${action === "tab-" + section}"` : ""}>${escapeHtml(label)}</button>`;
  const reportView = createPathReportView({ host: get("pathReportBody"), report: pathReport, button,
    onFailure: reportFailure, onLocate: locateReportRow,
    captureFailure() {
      const revision = dialogRevision;
      return (error, operation, owner) => reportFailure(error, operation, owner, undefined, revision);
    } });
  const host = get("pathCandidates"), editor = host.closest?.(".path-editor");
  search.closest?.("label")?.setAttribute("data-list-sticky", "");
  const candidateList = createQueryList({
    host, label: "Endpoint matches", estimate: 68, scrollRoot: editor,
    empty: () => "No matching endpoints",
    onFailure: (error, start, end) => candidateFailure(error, "show-path.candidates", current, { start, end }),
    renderRow(i, e) {
      const direction = e.direction === "unknown" ? "unknown direction" : e.direction;
      const detail = [e.kind, direction, e.owner && "in " + e.owner].filter(Boolean).join(" · ");
      return `<div class="path-row"><span>${escapeHtml(e.label)} <small>· ${escapeHtml(detail)}</small></span><div class="path-row-actions">${button("Start +", "starts", i)}${button("End +", "ends", i)}</div></div>`;
    }
  });
  const lookup = createPathSearch({ context, getDraft: () => drafts.value, fail: candidateFailure, display,
    redraw() {
      drawDraft();
      if (labelError && message.textContent === labelError) message.textContent = "";
      if (labelError && reportMessage?.textContent === labelError) {
        reportMessage.hidden = true;
        reportMessage.textContent = "";
      }
      labelError = null;
    },
    partial(owner, details) {
      log("warning", "graph", "Endpoint search is partial", { ...owner.diagnostic, operation: "show-path.find",
        code: "show-path.find.partial", outcome: "partial", ...details });
    } });
  let endpointError, labelError;
  function candidateFailure(error, operation, owner, details) {
    reportFailure(error, operation, { ...owner, diagnostic: { ...owner?.diagnostic, ...details } });
    if (operation === "show-path.find") endpointError = message.textContent;
    if (operation === "show-path.inspect") labelError = message.textContent;
  }
  function candidates(edited = false) { if (!editorHidden()) lookup.refresh(search.value, edited); }
  function display(rows, { changed, term, index } = {}) {
    if (!rows || changed) {
      if (endpointError && endpointError === message.textContent) message.textContent = "";
      endpointError = null;
    }
    if (!rows) { candidateList.clear(); return; }
    if (term !== undefined) search.value = term;
    candidateList.update(rows, changed);
    if (index !== undefined) candidateList.goTo(index);
  }
  host.addEventListener("click", event => {
    if (event.target.closest("[data-query-resume]")) candidateList.resume();
  });
  function timingChanged() {
    return timingRows?.paths !== current?.timingPaths || timingRows?.scope !== current?.scope ||
      timingRows?.unit !== current?.timingUnit || timingRows?.side !== current?.side;
  }
  function drawTimingPaths() {
    if (!timingPathList || !timingChanged()) return;
    const paths = current?.timingPaths;
    const open = timingPathList.querySelector("details")?.open;
    timingPathList.hidden = !current?.hierarchy || !paths?.length;
    timingPathList.innerHTML = timingPathList.hidden ? "" : renderTimingPaths(paths, current.timingUnit, open);
    timingRows = { paths, scope: current?.scope, side: current?.side, unit: current?.timingUnit };
  }
  function drawDraft() {
    const draft = drafts.value;
    lookup.prepareLabels(current, draft);
    if (acrossHierarchy) acrossHierarchy.checked = Boolean(draft?.acrossHierarchy);
    if (acrossHierarchy) pathHierarchyOption.hidden = !current?.hierarchy;
    drawTimingPaths();
    draftHost.innerHTML = formatPathDraft(draft, key => lookup.label(key), current?.endpointId);
    const dirty = hasPathDraftChanges(draft, current?.query);
    const status = pathDraftStatus;
    panel.toggleAttribute("data-draft-dirty", dirty);
    status.hidden = !dirty && !pending;
    status.textContent = dirty ? "Unapplied changes. " + (current?.path ? "Report shows the last applied query." : "Apply to update the view.") : "";
    if (pending) status.textContent = pending.action === "clear" ? "Clearing query…" : pending.action === "toggle" ? "Updating path filter…" :
      hasPathDraftChanges(draft, pending.candidate) ? "Unapplied changes. A previous query is still running." : "Applying query…";
    clearButton.hidden = !current?.query && !draft?.starts.length && !draft?.ends.length;
    toggle.hidden = !current?.query;
    toggle.textContent = current?.query?.enabled ? "Turn off" : "Turn on";
    cancelButton.hidden = !pending && !drafts.resolving;
  }
  function drawReport() {
    const path = current?.path;
    pathReport.hidden = !path;
    pathReportLauncher.hidden = !path;
    if (!path) { reportView.clear(); closeReport(false); return; }
    pathReportScope.textContent = current.label + (current.side ? ` · Compare ${current.side === "left" ? "A" : "B"}` : "");
    let count;
    try { count = reportView.update({ current, section, sourceLevels }).length; }
    catch (error) { closeReport(false); throw error; }
    page = Math.min(page, Math.max(0, Math.ceil(count / pageSize) - 1));
  }
  function editDraft(next) {
    navigation++;
    drafts.edit(next);
    message.textContent = ""; drawDraft();
  }
  function draftForScope(enabled, preservePathMetadata = true) {
    requireValue(!enabled || current?.hierarchy, "DOMAIN_MISMATCH", "Cross-hierarchy paths require a Netlist design");
    const { acrossHierarchy: priorMode, rootModuleName, through, ...local } = drafts.value;
    return enabled ? { ...(preservePathMetadata ? drafts.value : local), acrossHierarchy: true } : local;
  }
  function setAcrossHierarchy(enabled) {
    const scoped = draftForScope(enabled);
    editDraft(enabled ? scoped : {
      ...scoped, starts: scoped.starts.filter(key => !current?.hierarchy?.label(key)),
      ends: scoped.ends.filter(key => !current?.hierarchy?.label(key))
    });
    candidates(true);
  }
  function add(key, side) {
    const draft = drafts.value;
    if (!current || !key || !current.lookup && !(draft.acrossHierarchy && current.hierarchy?.label(key, draft.rootModuleName)) &&
        !current.index().endpoints.has(key)) return;
    openPanel(false);
    navigation++;
    drafts.change(side, [key]);
    message.textContent = ""; drawDraft();
  }
  async function commit(action, fromCommand = false, acrossHierarchy, timingPath, replacement) {
    const owner = current;
    if (!owner) return;
    drafts.cancel();
    navigation++;
    const draft = drafts.value;
    if (action === "clear" && !owner.query && !pending) {
      drafts.edit({ starts: [], ends: [] }); message.textContent = "";
      candidates(true);
      drawDraft();
      return;
    }
    const applyDraft = replacement ?? (acrossHierarchy === undefined ? draft : draftForScope(acrossHierarchy, false));
    let candidate = timingPath ? { acrossHierarchy: true } : action === "clear" ? null : normalizeShowPath(action === "toggle" ?
      { ...owner.query, enabled: !owner.query.enabled } : { ...applyDraft, enabled: true });
    pending?.controller.abort();
    const request = { controller: beginPathRequest(activity, owner, candidate, action), scope: owner.scope, draft, candidate, action,
      queryKey: drafts.queryKey(candidate), keepDraft: action === "toggle" };
    const { signal } = request.controller;
    pending = request;
    const cancelled = () => {
      if (pending !== request) return;
      pending = null;
      if (owner.scope !== current?.scope) return;
      message.textContent = "Cancelled";
      drawDraft();
    };
    signal.addEventListener("abort", cancelled, { once: true });
    try {
      message.textContent = ""; drawDraft();
      if (timingPath) {
        const query = owner.lookup ? await owner.lookup({ kind: "timing", path: timingPath }, { signal, onProgress: request.controller.update })
          : resolveTimingPath(owner.hierarchy, timingPath);
        if (signal.aborted || pending !== request || !isCurrentReport(owner) || drafts.value !== request.draft) {
          request.controller.abort(); return;
        }
        candidate = normalizeShowPath({ ...query, enabled: true });
        Object.assign(request, { draft: candidate, candidate, queryKey: drafts.queryKey(candidate) });
        editDraft(candidate);
      }
      const result = await owner.apply(candidate, signal, () => request === pending && owner.scope === context()?.scope);
      if (request !== pending || signal.aborted || owner.scope !== context()?.scope || !result) {
        if (!result && pending === request) cancelled();
        if (fromCommand) throw new DOMException("Path query superseded", "AbortError");
        return;
      }
      if (result) {
        sync(true, true);
        const path = current?.path;
        const cycleOnly = path?.reasons?.length === 1 &&
          ["combinational-cycle", "structural-cycle"].includes(path.reasons[0]);
        message.textContent = path?.status === "no-path" ? "No path between these endpoints."
          : cycleOnly ? "Partial path: feedback detected. See Path information."
          : pathDrawingLimitedOnly(path) ? "Partial path: drawing limit reached. See Path information." : path?.boundaryDiagnosticCount
          ? "Partial path: unresolved logic boundaries. See Path information." : "Query applied.";
        const cross = candidate?.acrossHierarchy;
        const partial = path?.status === "partial" || path?.reasons?.length || path?.endpointsTruncated;
        if (partial || path?.unknownDistanceCount) {
          try { log("warning", "graph", partial ? "Show Path returned partial results" : "Some Show Path distances are unknown", { ...owner.diagnostic,
            operation: cross ? "show-path.cross-hierarchy" : "show-path.apply",
            code: !partial ? "show-path.distance-unknown" :
              cross && path.code === "show-path.budget-truncated" ? path.code : "show-path.partial",
            reasons: path.reasons, endpointsTruncated: path.endpointsTruncated, unknownDistanceCount: path.unknownDistanceCount,
            startCount: path.startCount, endCount: path.endCount, nodeCount: path.nodeIds.size, wireCount: path.edgeIds.size,
            boundaryDiagnosticCount: path.boundaryDiagnosticCount || 0,
            boundaryDiagnosticsTruncated: Boolean(path.boundaryDiagnosticsTruncated ||
              path.boundaryDiagnosticCount > SHOW_PATH_POLICY.maximumBoundaryDiagnostics),
            boundaryDiagnostics: (path.boundaryDiagnostics || []).slice(0, SHOW_PATH_POLICY.maximumBoundaryDiagnostics)
              .map(({ source, ...diagnostic }) => ({ ...diagnostic, inference: source })) }); } catch {}
        }
        if (action === "apply") openReport();
      }
    } catch (error) {
      if (signal.aborted || request !== pending || owner.scope !== context()?.scope || error?.name === "AbortError") {
        if (fromCommand) throw new DOMException("Path query superseded", "AbortError");
        return;
      }
      if (fromCommand) throw error;
      const { activityId, read } = request.controller;
      const source = activityId ? { scope: owner.scope, diagnostic: { ...owner.diagnostic, activityId, phase: read().phase } } : owner;
      reportFailure(error, candidate?.acrossHierarchy ? "show-path.cross-hierarchy" : "show-path.apply", source, request.draft);
    } finally {
      request.controller.finish?.();
      signal.removeEventListener("abort", cancelled);
      if (pending === request) { pending = null; sync(true); }
    }
  }
  async function action(event) {
    const el = event.target.closest("[data-path-action]");
    if (!el) return;
    const type = el.dataset.pathAction, i = Number(el.dataset.index);
    const reportOwner = reportView.owner;
    sync();
    const owner = current, ownerDraft = drafts.value, reportRevision = dialogRevision;
    if (reportActions.has(type) && !isCurrentReport(reportOwner, owner)) return;
    try {
      if (type === "open" || type === "open-report") { openPath(event); return; }
      if (type === "close-report") { closeReport(); return; }
      if (type === "edit-query") { closeReport(false); openPanel(true); return; }
      if (["apply", "clear", "toggle"].includes(type)) return await commit(type);
      if (type === "timing-path") {
        if (el.isConnected === false || timingChanged() || !owner?.timingPaths?.[i]) return;
        return await commit("apply", false, undefined, owner.timingPaths[i]);
      }
      if (type === "cancel") { drafts.cancel(); pending?.controller.abort(); message.textContent = "Cancelled"; return; }
      if (type === "starts" || type === "ends") {
        if (el.isConnected !== false) return add(lookup.at(i)?.key, type);
        return;
      }
      if (type.startsWith("remove-")) {
        const side = type.slice(7);
        editDraft({ ...ownerDraft, [side]: ownerDraft[side].filter((_, index) => index !== i) }); return;
      }
      if (type.startsWith("tab-")) { section = type.slice(4); page = 0; }
      if (type === "select-row") { reportView.select(i); return; }
      if (type === "copy-report") return await copyText(reportView.copy());
      if (type === "export") return await exportSvg(current.side);
      const row = reportView.rows[i];
      if (type === "copy") return await copyText(row.copyName || row.label);
      if (type === "locate") return await locateReportRow(row, current);
      if (type === "from") { requirePathLevels(owner.path); await distancesFrom(owner, row); }
      if (type === "all") { distances.cancel(); sourceLevels = null; }
      drawReport();
    } catch (error) { if (error?.name !== "AbortError") reportFailure(error, "show-path." + type, owner, ownerDraft, reportRevision); }
  }
  panel.addEventListener("click", action);
  reportDialog?.addEventListener?.("click", action);
  reportDialog?.addEventListener?.("cancel", (event) => {
    event.preventDefault();
    try { closeReport(); } catch (error) { reportFailure(error, "show-path.report-close"); }
  });
  reportDialog?.addEventListener?.("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    try { closeReport(); } catch (error) { reportFailure(error, "show-path.report-close"); }
  });
  showPathButton?.addEventListener("click", openPath);
  for (const [id, side] of [["openLeftPathForSvg", "left"], ["openRightPathForSvg", "right"]]) {
    get(id)?.addEventListener("click", event => {
      if (read(side)?.side !== side) return;
      navigation++;
      explicitSide = side;
      openPath(event);
    });
  }
  pathToolbar?.addEventListener("click", action);
  const visibility = new doc.defaultView.MutationObserver(() => {
    if (!editorHidden()) sync(true);
    else lookup.clear();
  });
  visibility.observe(panel, { attributes: true, attributeFilter: ["hidden"] });
  if (navigator) visibility.observe(navigator, { attributes: true, attributeFilter: ["hidden", "inert"] });
  function searchEndpoints(event) {
    drafts.cancel();
    navigation++;
    if (event?.isComposing) { lookup.clear(); return; }
    if (editor) editor.scrollTop = 0;
    try { sync(); candidates(true); } catch (error) { reportFailure(error, "show-path.inspect"); }
  }
  search.addEventListener("input", searchEndpoints);
  search.addEventListener("compositionend", searchEndpoints);
  acrossHierarchy?.addEventListener("change", () => {
    try { setAcrossHierarchy(acrossHierarchy.checked); } catch (error) { reportFailure(error, "show-path.cross-hierarchy"); }
  });
  sidePicker.addEventListener("change", () => { navigation++; explicitSide = sidePicker.value; sync(true); });
  doc.addEventListener("show-path-add", async (event) => {
    sync(); const { result, side } = event.detail;
    const owner = current, ticket = ++navigation;
    openPanel(false);
    try {
      const sideResult = await navigateResult(result, explicitSide);
      const document = context()?.diagnostic;
      if (sideResult === null || ticket !== navigation || !owner || owner.diagnostic.documentId !== document?.documentId ||
          owner.diagnostic.documentRevision !== document?.documentRevision) return;
      explicitSide = sideResult; sync(true);
      const target = current, key = await current?.searchKey(result);
      if (ticket !== navigation || !isCurrentReport(target)) return;
      if (key) { add(key, side); search.focus(); }
      else { search.value = result.label; message.textContent = "Choose the endpoint in the current module."; sync(true); }
    } catch (error) { if (ticket === navigation && error?.name !== "AbortError") reportFailure(error, "show-path.add", owner); }
  });
  pathSelection.addEventListener("click", async (event) => {
    const side = event.target.closest("[data-path-selection]")?.dataset.pathSelection;
    const ticket = ++navigation; explicitSide = undefined; sync(true);
    const owner = current;
    const inspectingResult = () => Boolean(doc.querySelector?.("#inspectorPanel [data-analysis-result]"));
    if (side && !inspectingResult()) try {
      const key = owner?.resolveSelectedKey ? await owner.resolveSelectedKey() : selection;
      if (ticket === navigation && isCurrentReport(owner) && !inspectingResult()) add(key, side);
    } catch (error) {
      if (ticket === navigation && isCurrentReport(owner) && error?.name !== "AbortError") reportFailure(error, "show-path.add", owner);
    }
  });
  subscribe(schedule);
  new doc.defaultView.MutationObserver(schedule).observe(get("statusBar"), { childList: true, characterData: true, subtree: true });
  sync(true);
  function requireValue(value, code, message) {
    if (!value) throw Object.assign(new Error(message), {code});
    return value;
  }
  async function distancesFrom(owner, row) {
    const next = await distances.read(owner, row);
    if (!isCurrentReport(owner)) throw new DOMException("Report changed", "AbortError");
    sourceLevels = next; section = "ends"; page = 0;
  }
  function reportPage() {
    const path = requireValue(current.path, "NO_PATH_REPORT", "Apply a path query first");
    drawReport();
    const entries = reportView.rows.slice(page * pageSize, (page + 1) * pageSize).map(row => {
      const range = sourceLevels?.values.get(row.id);
      return {...row, visible:current.visible(row.displayId),
        ...(sourceLevels && section !== "boundaries" ? {reachable:sourceLevels.values.has(row.id), min:range?.min, max:range?.max} : {})};
    });
    return { ...drafts.conditions(current, current.query), section, page:page + 1, status:path.status, partial:path.status === "partial" || Boolean(path.endpointsTruncated),
      ...(path.distancesAvailable === false && { distancesAvailable: false, distanceNote: PATH_LEVELS_UNAVAILABLE }),
      reasons:path.reasons, starts:path.startCount,
      boundaryDiagnostics:path.boundaryDiagnostics || [], boundaryDiagnosticCount:path.boundaryDiagnosticCount || 0,
      boundaryDiagnosticsTruncated:Boolean(path.boundaryDiagnosticsTruncated),
      ends:path.endCount, from:sourceLevels?.label || null, ...reportView.summary, entries};
  }
  const { searchAt } = lookup;
  function reportAt(targetSection, targetPage, clearFilter = false) {
    const path = requireValue(current.path, "NO_PATH_REPORT", "Apply a path query first");
    if (targetSection === "levels") requirePathLevels(path);
    requireValue(Number.isSafeInteger(targetPage) && targetPage > 0,"INVALID_ARGUMENT","Expected a positive page number");
    const count = targetSection === section && !clearFilter ? reportView.rows.length : targetSection === "levels" ? path.levels.size
      : targetSection === "boundaries" ? current.boundaries.length : path[targetSection].length;
    requireValue(targetPage <= Math.max(1,Math.ceil(count / pageSize)), "PAGE_OUT_OF_RANGE","Report page is out of range");
    if (clearFilter && targetSection === section) reportView.clearFilter();
    section = targetSection; page = targetPage - 1;
    const result = reportPage();
    reportView.showIndex(page * pageSize);
    return result;
  }
  return async function runPathCommand({name, args, opts, signal, runActivity = start => start()}) {
    if (name === "path cancel") {
      if (opts.side) requireValue(read()?.side, "INVALID_SIDE", "Only Compare has path sides");
      const target = opts.side ? read(opts.side === "A" ? "left" : "right") : context();
      requireValue(target, "NO_DOCUMENT", "Open a design first");
      const cancelled = Boolean(pending && pending.scope === target.scope && !pending.controller.signal.aborted);
      if (cancelled) pending.controller.abort();
      return { cancelled: drafts.cancel(target.scope) || cancelled };
    }
    if (opts.side) {
      requireValue(read()?.side, "INVALID_SIDE", "Only Compare has path sides");
      explicitSide = opts.side === "A" ? "left" : "right";
    }
    openPanel();
    requireValue(current, "NO_DOCUMENT", "Open a design first");
    const snapshot = () => drafts.snapshot(current);
    const resolve = (names, root, accept) => {
      const owner = current;
      navigation++;
      const result = drafts.resolve(owner, signal, options => owner.lookup
        ? owner.lookup({ kind: "resolve", names, root }, options)
        : names.map(name => resolvePathEndpoint(owner, name, root)), accept);
      cancelButton.hidden = !pending && !drafts.resolving;
      return result.finally(() => { cancelButton.hidden = !pending && !drafts.resolving; });
    };
    switch (name) {
      case "path open":
      case "path draft": return snapshot();
      case "path find":
        requireValue(!opts.local || !opts["cross-hierarchy"], "INVALID_ARGUMENT", "Choose either --local or --cross-hierarchy");
        if (opts["cross-hierarchy"]) requireValue(current.hierarchy, "DOMAIN_MISMATCH", "Cross-hierarchy paths require a Netlist design");
        return searchAt(args[0],Number(opts["page-number"] || 1),opts.local ? false : opts["cross-hierarchy"] ? true : undefined,signal);
      case "path add":
      case "path remove": {
        const key = {start:"starts", end:"ends"}[args[0]];
        requireValue(key, "INVALID_ARGUMENT", "Choose start or end");
        return resolve(args.slice(1), drafts.value.rootModuleName, changes => {
          drafts.change(key, changes, name === "path remove");
          message.textContent = ""; drawDraft();
          return snapshot();
        });
      }
      case "path apply": {
        requireValue(!opts.local || !opts["cross-hierarchy"], "INVALID_ARGUMENT", "Choose either --local or --cross-hierarchy");
        const acrossHierarchy = opts.local ? false : opts["cross-hierarchy"] ? true : undefined;
        if (opts.from === undefined && opts.to === undefined && opts.through === undefined) {
          const draft = drafts.value;
          const reset = acrossHierarchy !== undefined && (draft.rootModuleName || draft.through?.length);
          const discarded = reset && { rootModuleName: draft.rootModuleName || null, through: [...(draft.through || [])] };
          await commit("apply", true, acrossHierarchy);
          return { ...reportPage(), ...(discarded && { discardedConstraints: discarded,
            notice: "Explicit scope resets the draft root and ordered through-points. Use path apply without flags to retain them." }) };
        }
        const owner = current;
        const starts = parseNavigationList(opts.from), ends = parseNavigationList(opts.to);
        const through = parseNavigationList(opts.through);
        requireValue(starts.length || ends.length, "INVALID_ARGUMENT", "Provide at least one endpoint");
        requireValue(!through.length || (starts.length && ends.length && !opts.local), "INVALID_ARGUMENT",
          "Ordered through-points require both endpoints and a cross-hierarchy path");
        const cross = acrossHierarchy ?? Boolean(through.length);
        requireValue(!cross || owner.hierarchy, "DOMAIN_MISMATCH", "Cross-hierarchy paths require a Netlist design");
        const names = [...starts, ...ends, ...through];
        return resolve(names, undefined, async keys => {
          const split = starts.length + ends.length;
          const replacement = { starts: keys.slice(0, starts.length), ends: keys.slice(starts.length, split),
            through: keys.slice(split), acrossHierarchy: cross };
          await runActivity(() => commit("apply", true, cross, undefined, replacement));
          return reportPage();
        });
      }
      case "path clear": await commit("clear",true); return snapshot();
      case "path enable":
        requireValue(current.query, "NO_PATH_REPORT", "Apply a path query first");
        requireValue(["on","off"].includes(args[0]), "INVALID_ARGUMENT", "Choose on or off");
        if (Boolean(current.query.enabled) !== (args[0] === "on")) await commit("toggle",true);
        return snapshot();
      case "path report":
        requireValue(!args.length || ["starts","ends","levels","boundaries"].includes(args[0]), "INVALID_ARGUMENT", "Unknown report section");
        return reportAt(args[0] || section, Number(opts["page-number"] || 1), opts["clear-filter"]);
      case "ui page": {
        const targetPage = Number(args[1]);
        if (args[0] === "path-search") return {list:args[0], ...await searchAt(search.value,targetPage,lookup.currentMode(),signal)};
        return reportAt(section,targetPage);
      }
      case "path distances": {
        const path = requireValue(current.path, "NO_PATH_REPORT", "Apply a path query first");
        requirePathLevels(path);
        if (opts.all) { distances.cancel(); sourceLevels = null; }
        else {
          const start = requireValue(resolveReportRow(path.starts, args[0]),
            "ENDPOINT_NOT_FOUND", "Unknown start in this report");
          requireValue(start.reachable, "UNREACHABLE", "Start is unreachable");
          await distancesFrom(current, start);
        }
        section = "ends"; page = 0;
        return reportPage();
      }
      case "path locate":
      case "path copy": {
        requireValue(current.path, "NO_PATH_REPORT", "Apply a path query first");
        drawReport();
        const row = requireValue(resolveReportRow(reportView.rows, args[0], page),
          "OBJECT_NOT_FOUND", "Unknown item on this report page");
        if (name === "path copy") return {text:row.copyName || row.label};
        const owner = current;
        requireValue(owner.visible(row.displayId), "OUTSIDE_VIEW", "Report item is outside the active view");
        await locateReportRow(row, owner);
        const next = context();
        requireValue(isCurrentReport(owner, next), "STALE_REFERENCE", "The path report changed during navigation");
        return { id: row.id, displayId: row.displayId,
          ...(owner.endpointId && { location: row.cutReason ? "display-boundary" : "object",
            selectionChanged: owner.selectedKey !== next.selectedKey ||
              owner.resolveSelectedKey?.() !== next.resolveSelectedKey?.() }) };
      }
      case "path export":
        requireValue(current.path, "NO_PATH_REPORT", "Apply a path query first");
        return {side:current.side};
    }
  };
}
