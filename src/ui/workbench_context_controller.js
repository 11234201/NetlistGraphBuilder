export function createWorkbenchContextController({ document, windowTarget, readContext, closeLog, onStatusFailure }) {
  const get = (id) => document.getElementById(id);
  const removers = [];
  let frame = null;
  let disposed = false;
  const listen = (target, type, handler) => {
    target?.addEventListener(type, handler);
    removers.push(() => target?.removeEventListener(type, handler));
  };
  const text = (id, value) => {
    const element = get(id);
    if (element && element.textContent !== value) element.textContent = value;
  };
  const modeName = (mode) => mode === "hierarchy-overview" ? "Hierarchy Overview"
    : mode === "search-first" ? "Search-first" : mode === "focused" || mode === "cone" ? "Focused" : "Whole";
  function refresh() {
    if (disposed) return;
    const context = readContext();
    const compare = context.compareActive;
    refreshExportGuide(context, get, text);
    const title = compare ? `${context.leftModuleName || "A"} / ${context.rightModuleName || "B"}` : context.moduleLabel;
    text("workspaceTitle", title);
    get("workspaceTitle").title = title;
    const mode = (view, path) => modeName(view) + (path ? " · Show Path" : "");
    const left = mode(context.leftMode, context.leftPath), right = mode(context.rightMode, context.rightPath);
    text("workspaceMode", compare ? `A: ${left} · B: ${right}` : mode(context.viewMode, context.pathEnabled));
    text("workspaceModeSummary", compare ? compareModeSummary(left, right) : "");
    const modes = get("workspaceModes");
    if (compare) modes.tabIndex = 0;
    else modes.removeAttribute("tabindex");
    const whole = get("wholeViewButton");
    const label = wholeViewLabel(context);
    if (whole.title !== label) {
      whole.title = label;
      whole.setAttribute("aria-label", label);
    }
    const focused = get("focusedViewButton").classList.contains("is-active");
    if (!focused && get("focusedToolbar").contains(document.activeElement)) get("wholeViewButton").focus();
    get("focusedToolbar").hidden = !focused;
    text("focusedDepthScope", compare ? "Depths: both views" : "Depths: this view");
    const activeRoot = get("focusedRootsList").querySelector(".is-active");
    text("focusedRootPreview", context.focusedRootPreview || activeRoot?.querySelector("[data-focused-root-activate]")?.textContent ||
      activeRoot?.textContent?.replace(/×$/, "") || "Choose a cell and add a root");
    text("sourceBadge", context.sourceLabel);
    get("sourceBadge").title = context.sourceLabel;
    const status = get("statusBar");
    if (status.title !== status.textContent) status.title = status.textContent;
    text("providerStatus", context.providerLabel || get("layoutProviderSelect").selectedOptions[0]?.textContent || "");
    get("compareNavigationNote").hidden = !compare;
    const inspectorSide = get("selectionDetails")?.dataset?.analysisResult
      ? get("netlistAnalysisDetail")?.dataset?.side : context.selectedSide;
    text("inspectorScope", compare ? (inspectorSide === "right" ? "B" : inspectorSide === "left" ? "A" : "Choose a side") : "Single");
    for (const side of document.querySelectorAll("[data-compare-side]")) side.classList.toggle("is-active-side", compare && side.dataset.compareSide === (context.activeSide || context.selectedSide || "left"));
    const draft = compare && (get("leftModuleSelect").value !== context.leftModuleName || get("rightModuleSelect").value !== context.rightModuleName);
    text("compareDraftStatus", draft ? "Not applied" : "");
    const linked = [];
    if (get("syncCompareInput").checked) linked.push("pan/zoom");
    if (get("syncCompareSelectionInput").checked) linked.push("click");
    if (get("syncCompareFocusInput").checked) linked.push("roots");
    text("compareSyncSummary", linked.length ? `Linked: ${linked.join(", ")}` : "Independent views");
    const diagnostics = get("diagnosticsList");
    const count = /no diagnostics/i.test(diagnostics.textContent) ? 0 : diagnostics.children.length;
    text("diagnosticsCount", String(count));
  }
  function scheduleRefresh() {
    if (disposed || frame !== null) return;
    frame = windowTarget.requestAnimationFrame(() => { frame = null; refresh(); });
  }
  function toggleDiagnostics(open) {
    if (get("toggleDiagnosticsButton").hidden) return;
    get("diagnosticsDrawer").hidden = !open;
    get("toggleDiagnosticsButton").setAttribute("aria-expanded", String(open));
    if (open) closeLog();
  }
  listen(get("statusSourcesButton"), "click", () => {
    const dialog = get("statusSourcesDialog");
    if (dialog.open) return;
    const context = readContext();
    const compare = context.compareActive;
    const source = side => document.querySelector(`[data-compare-side="${side}"] > header`)?.dataset?.sourceFile || context.sourceLabel;
    try {
      // Keep the selection stable while copying, even if another job finishes.
      const result = get("statusResultText"), first = get("statusSourceText"), second = get("statusSourceBText");
      result.value = get("statusBar").textContent;
      text("statusSourceLabel", compare ? "A · Applied source" : "Source");
      first.value = compare ? source("left") : context.sourceLabel;
      get("statusSourceB").hidden = !compare;
      second.value = compare ? source("right") : "";
      dialog.showModal();
      result.scrollTop = 0;
      // Long paths often differ only in the filename or its numbered suffix.
      first.scrollTop = first.scrollHeight;
      if (compare) second.scrollTop = second.scrollHeight;
    } catch (error) {
      onStatusFailure?.({ error, operation: "workbench.status", code: "workbench.status-unavailable",
        documentId: context.documentId, documentRevision: context.sourceRevision ?? context.documentRevision,
        view: compare ? "compare" : "single", outcome: "kept-status" });
    }
  });
  listen(get("toggleDiagnosticsButton"), "click", () => toggleDiagnostics(get("diagnosticsDrawer").hidden));
  listen(get("closeDiagnosticsButton"), "click", () => toggleDiagnostics(false));
  listen(get("closeProcessLogButton"), "click", closeLog);
  listen(get("toggleProcessLogButton"), "click", () => { if (!get("processLogList").hidden) toggleDiagnostics(false); });
  listen(document, "click", (event) => {
    const action = event.target.closest(".menu-action");
    // A file input's default picker action follows click dispatch. Keep its
    // disclosure rendered until selection/cancellation so the picker can open.
    if (action && !action.disabled && !action.querySelector("input[type=file]")) {
      const menu = action.closest("details.toolbar-menu");
      if (menu) menu.open = false;
    }
    scheduleRefresh();
  });
  listen(document, "change", scheduleRefresh);
  for (const input of document.querySelectorAll("label.menu-action input[type=file]")) {
    const closeImportMenu = () => {
      const menu = input.closest("details.toolbar-menu");
      if (!menu?.open) return;
      const restoreFocus = menu.contains(document.activeElement);
      menu.open = false;
      if (restoreFocus) menu.querySelector("summary")?.focus();
    };
    listen(input, "change", closeImportMenu);
    listen(input, "cancel", closeImportMenu);
  }
  listen(document, "keydown", (event) => {
    const label = event.target.closest("label[tabindex]");
    if (label && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      (label.htmlFor ? get(label.htmlFor) : label.querySelector("input[type=file]"))?.click();
    }
  });
  const observer = new windowTarget.MutationObserver(() => {
    if (!get("processLogList").hidden) toggleDiagnostics(false);
    scheduleRefresh();
  });
  for (const id of ["statusBar", "diagnosticsList", "focusedRootsList", "moduleHierarchyCurrent"]) {
    observer.observe(get(id), { childList: true, subtree: true, characterData: true });
  }
  observer.observe(get("focusedViewButton"), { attributes: true, attributeFilter: ["class"] });
  observer.observe(get("comparePanel"), { attributes: true, attributeFilter: ["hidden"] });
  observer.observe(get("processLogList"), { attributes: true, attributeFilter: ["hidden"] });
  refresh();
  return Object.freeze({
    refresh, scheduleRefresh,
    dispose() {
      disposed = true;
      observer.disconnect();
      if (frame !== null) windowTarget.cancelAnimationFrame(frame);
      for (const remove of removers) remove();
    }
  });
}

function refreshExportGuide({ compareActive, leftPath, rightPath, graphId, svgExportHint }, get, text) {
  get("searchFirstSvgHint").hidden = compareActive || !!graphId || !svgExportHint || !get("exportSvgButton").disabled;
  if (svgExportHint) text("searchFirstSvgHint", svgExportHint);
  get("compareSvgGuide").hidden = !compareActive;
  text("exportSvgButton", compareActive ? "Export SVG (Single only)" : "Export SVG");
  if (!compareActive) return;
  text("openLeftPathForSvg", leftPath ? "Open A path report" : "Show Path for A…");
  text("openRightPathForSvg", rightPath ? "Open B path report" : "Show Path for B…");
  const instruction = leftPath && rightPath
    ? "Open either Show Path report and choose Export SVG to save that side’s applied view."
    : leftPath || rightPath
      ? `Choose Export SVG in the ${leftPath ? "A" : "B"} report. For ${leftPath ? "B" : "A"}, apply a Show Path query first.`
      : "Apply a Show Path query for A or B, then choose Export SVG in the Path information report.";
  text("compareSvgHint", instruction);
}

export function compareModeSummary(left, right) {
  const compact = mode => mode.replace("Hierarchy Overview", "Overview").replace(" · Show Path", " + Path");
  return left === right ? `A/B · ${compact(left)}` : `A: ${compact(left)} · B: ${compact(right)}`;
}

export function wholeViewLabel({ wholeNodeCount, wholeNodeThreshold, compareActive }) {
  const title = compareActive ? "Whole modules" : "Whole module";
  if (!(wholeNodeCount > wholeNodeThreshold)) return title;
  const count = wholeNodeCount < 1000 ? wholeNodeCount : `${Number((wholeNodeCount / 1000).toFixed(1))}k`;
  return `${title} (~${count} nodes)`;
}
