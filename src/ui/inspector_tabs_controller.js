import { createLatestFrameScheduler } from "./frameScheduler.js";
import { updateInspectionPanel } from "./inspection_paging.js";

// A history restoration and an ordinary selection can name the very same
// object. Only a successful Back may restore the source of a followed link.
const returning = new WeakSet();
export function markInspectorReturn(document) {
  if (!document) return;
  returning.add(document);
  queueMicrotask(() => returning.delete(document));
}

const TAB_LABELS = Object.freeze({
  connections: "Connections",
  attributes: "Attributes",
  analysis: "Analysis",
  timing: "Timing",
  adjust: "Adjust"
});

export function createInspectorTabsController({
  container,
  analysisDetail,
  onObjectRefresh = () => {},
  onAnalysisChange = () => {},
  summaryButton = null,
  scrollContainer = container,
  copyText,
  onCopyError = () => {},
  initialTab = "connections",
  onTabChange = () => {},
  MutationObserverClass = globalThis.MutationObserver,
  ResizeObserverClass = globalThis.ResizeObserver,
  requestFrame,
  cancelFrame
}) {
  if (!container) throw new Error("Inspector tabs require a content container");
  let activeTab = Object.hasOwn(TAB_LABELS, initialTab) ? initialTab : "connections";
  let visibleResult = null;
  let returnTab = null;
  let objectScroll = 0;
  let preferredTab = activeTab;
  let identity = null;
  const pageState = new Map();
  let linkSource;
  function tabState(tab = activeTab) {
    if (!pageState.has(tab)) pageState.set(tab, {});
    return pageState.get(tab);
  }
  let resultScroll = 0;
  let disposed = false;
  let observedSummary = null;
  let inferenceDetails = null;
  let canonicalDetails = null;
  let summaryHeight = null;
  let pendingScroll = false;
  const fallbackMeasure = createLatestFrameScheduler(() => {
    if (disposed) return;
    const height = observedSummary?.getBoundingClientRect?.().height;
    restoreScroll();
    setSummaryHeight(height);
  }, { requestFrame, cancelFrame });
  const observer = MutationObserverClass ? new MutationObserverClass(records => {
    // A witness or union page can change without replacing the inspected
    // object. A change of target still replaces children on the host itself.
    if (analysisDetail && records?.length && records.every(({ target }) =>
      target !== analysisDetail && analysisDetail.contains(target))) return;
    // Paging and native disclosures only replace the body of an existing
    // panel. Rebuilding the tab bar would also restore an obsolete scrollTop.
    if (records?.length && records.every(record =>
      record.target.closest?.("[data-object-attributes], [data-object-connections], [data-object-analysis]"))) {
      if (records.some(record => record.target.closest("[data-object-analysis]"))) onObjectRefresh(container);
      return;
    }
    refresh();
  }) : null;
  const summaryObserver = ResizeObserverClass ? new ResizeObserverClass((entries) => {
    if (disposed) return;
    const entry = entries.find((entry) => entry.target === observedSummary);
    if (!entry) return;
    // ResizeObserver runs after layout. Its border box includes summary padding
    // and borders, without forcing the newly replaced inspector/SVG to reflow.
    const box = entry.borderBoxSize?.[0] || entry.borderBoxSize;
    const height = box?.blockSize ?? observedSummary?.getBoundingClientRect?.().height;
    restoreScroll();
    setSummaryHeight(height);
  }) : null;
  const sections = () => [...container.querySelectorAll("[data-inspector-section]")];
  const observe = () => observer?.observe(container, { childList: true, subtree: true });

  function setSummaryHeight(height) {
    const nextHeight = Number.isFinite(height) ? Math.max(0, height) : 0;
    if (nextHeight === summaryHeight) return;
    summaryHeight = nextHeight;
    container.style?.setProperty("--inspector-summary-height", `${nextHeight}px`);
  }

  function trackSummary(summary) {
    summaryObserver?.disconnect();
    observedSummary = summary;
    pendingScroll = true;
    // Reobserve even an unchanged summary: a content refresh can clamp scrolling
    // without resizing the header. The next delivery restores it after layout.
    if (summary && summaryObserver) summaryObserver.observe(summary, { box: "border-box" });
    else if (summary) fallbackMeasure.schedule();
    else {
      fallbackMeasure.cancel();
      restoreScroll();
      setSummaryHeight(0);
    }
  }

  function restoreScroll() {
    if (!pendingScroll) return;
    scrollContainer.scrollTop = visibleResult ? resultScroll : tabState().scrollTop || 0;
    pendingScroll = false;
  }

  function positionPage(title) {
    pendingScroll = false;
    const tabs = container.querySelector("[data-inspector-tabs]");
    if (!tabs) return;
    // Only an explicit page action measures geometry. The summary and the
    // wrapping tab bar both remain sticky above the scrollable content.
    const top = tabs.getBoundingClientRect().bottom + 6;
    scrollContainer.scrollTop += title.getBoundingClientRect().top - top;
    handleScroll();
  }

  function refresh() {
    if (disposed) return;
    observer?.disconnect();
    try {
      refreshPanels();
      // Restoring a traversal page replaces its links while observation is paused.
      onObjectRefresh(container);
    } finally { if (!disposed) observe(); }
  }

  function refreshPanels() {
    const summary = container.querySelector("[data-inspector-summary]");
    const nextIdentity = summary?.dataset.selectionIdentity || null;
    const nextInferenceDetails = container.querySelector("[data-inspector-inference-details]");
    const nextCanonicalDetails = summary?.querySelector?.(".inspector-canonical-name");
    // The old native disclosure still owns its open state after the markup
    // is detached. Carry it over only when refreshing the same selected object.
    if (nextIdentity && nextIdentity === identity && inferenceDetails && nextInferenceDetails && nextInferenceDetails !== inferenceDetails) {
      nextInferenceDetails.open = inferenceDetails.open;
    }
    inferenceDetails = nextInferenceDetails;
    if (nextIdentity && nextIdentity === identity && canonicalDetails && nextCanonicalDetails) {
      nextCanonicalDetails.open = canonicalDetails.open;
    }
    canonicalDetails = nextCanonicalDetails;
    if (nextIdentity !== identity) {
      identity = nextIdentity;
      pageState.clear();
      if (identity && linkSource?.identity === identity && returning.has(container.ownerDocument)) {
        preferredTab = linkSource.tab;
        pageState.set(preferredTab, linkSource.state);
        linkSource = null;
      } else if (linkSource?.destination && identity !== linkSource.destination) {
        linkSource = null;
      } else if (linkSource && identity) {
        linkSource.destination = identity;
      }
      returnTab = null;
      resultScroll = 0;
    }
    const panels = sections();
    let nav = container.querySelector("[data-inspector-tabs]");
    if (!panels.length) {
      nav?.remove();
      activeTab = "connections";
      updateVisibility();
      trackSummary(summary);
      return;
    }
    activeTab = panels.some((panel) => panel.dataset.inspectorSection === preferredTab) ? preferredTab : "connections";
    if (!nav) {
      nav = container.ownerDocument.createElement("div");
      nav.className = "inspector-tabs";
      nav.dataset.inspectorTabs = "";
      nav.setAttribute("role", "tablist");
      nav.setAttribute("aria-label", "Object details");
      (panels[0].parentElement || container).insertBefore(nav, panels[0]);
    }
    const prefix = container.id || "inspector";
    const buttons = panels.map((panel) => {
      const tab = panel.dataset.inspectorSection;
      if (!Object.hasOwn(TAB_LABELS, tab)) return "";
      panel.id = `${prefix}-panel-${tab}`;
      panel.tabIndex = 0;
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-labelledby", `${prefix}-tab-${tab}`);
      return `<button type="button" id="${prefix}-tab-${tab}" data-inspector-tab="${tab}" role="tab" aria-controls="${panel.id}">${TAB_LABELS[tab]}</button>`;
    }).join("");
    // Keep existing tab buttons (including keyboard focus) on panel-only updates.
    if (nav.dataset.tabSignature !== buttons) {
      nav.innerHTML = buttons;
      nav.dataset.tabSignature = buttons;
    }
    updateVisibility();
    trackSummary(visibleResult ? null : summary);
  }

  function updateVisibility() {
    const summary = container.querySelector("[data-inspector-summary]");
    const result = activeTab === "analysis" && analysisDetail?.dataset.resultKey || null;
    if (summary) summary.hidden = Boolean(result);
    const open = container.querySelector('[data-inspector-action="open-in-module"]');
    if (open) open.hidden = Boolean(result);
    if (analysisDetail) {
      analysisDetail.hidden = activeTab !== "analysis";
      if (result) container.dataset.analysisResult = result;
      else delete container.dataset.analysisResult;
    }
    if (summaryButton && !container.ownerDocument?.body?.classList.contains("has-domain-workspace")) {
      const label = (result ? analysisDetail.dataset.summary : summary?.querySelector("[data-selection-label]")?.textContent) || "No selection";
      summaryButton.textContent = label;
      summaryButton.title = label;
    }
    for (const panel of sections()) {
      const tab = panel.dataset.inspectorSection;
      panel.hidden = Boolean(result) || tab !== activeTab;
      updateInspectionPanel(panel, tabState(tab), title => {
        if (!disposed && !panel.hidden && tab === activeTab && container.contains(panel)) positionPage(title);
      });
    }
    for (const button of container.querySelectorAll("[data-inspector-tab]")) {
      const selected = button.dataset.inspectorTab === activeTab;
      if (button.dataset.inspectorTab === "analysis" && analysisDetail?.id) {
        const panelId = (container.id || "inspector") + "-panel-analysis";
        button.setAttribute("aria-controls", result ? analysisDetail.id : panelId + " " + analysisDetail.id);
      }
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
      button.classList.toggle("is-active", selected);
    }
    if (visibleResult !== result) {
      if (result) resultScroll = scrollContainer.scrollTop = 0;
      if (!analysisDetail?.dataset.resultKey) returnTab = null;
      visibleResult = result;
      onAnalysisChange(result);
    }
  }

  function selectTab(tab, transient = false) {
    if (!sections().some((panel) => panel.dataset.inspectorSection === tab)) return false;
    if (activeTab !== tab || preferredTab !== tab) {
      handleScroll();
      preferredTab = tab;
      activeTab = tab;
      updateVisibility();
      if (!transient) { returnTab = null; onTabChange(tab); }
      trackSummary(visibleResult ? null : container.querySelector("[data-inspector-summary]"));
      restoreScroll();
    }
    return true;
  }

  async function handleClick(event) {
    if (identity && event.target.closest?.("[data-selection-target-kind]")) {
      handleScroll();
      const state = tabState();
      // Retain navigation coordinates only. Do not retain selection models,
      // target arrays, DOM or actions after the user follows an endpoint.
      linkSource = { identity, tab: activeTab, state: { ...state,
        stack: state.stack?.map(({ parent, index, key, ref, view }) => ({ parent, index, key, ref, view })) } };
    }
    const tab = event.target.closest?.("[data-inspector-tab]");
    if (tab && container.contains(tab)) {
      selectTab(tab.dataset.inspectorTab);
      return;
    }
    const copy = event.target.closest?.("[data-inspector-copy]");
    if (!copy || copy.disabled || !container.contains(copy)) return;
    const status = container.querySelector("[data-inspector-copy-status]");
    const selectionIdentity = identity;
    try {
      if (typeof copyText !== "function") throw new Error("Clipboard unavailable");
      await copyText(copy.dataset.inspectorCopy);
      if (status && container.contains(status)) status.textContent = copy.dataset.busCopy === "expression"
        ? "Expression copied." : copy.dataset.busCopy ? "Signal copied." : "Canonical name copied.";
    } catch (error) {
      if (disposed || selectionIdentity !== identity) return;
      if (status && container.contains(status)) status.textContent = copy.dataset.busCopy
        ? "Copy unavailable. Select and copy manually — " + copy.dataset.inspectorCopy
        : "Copy unavailable. Select the name to copy it manually.";
      try { onCopyError({ error, selectionIdentity, operation: "inspector.copy", code: "CLIPBOARD_WRITE_FAILED" }); }
      catch { /* The manual-copy fallback also works when the diagnostic sink is unavailable. */ }
    }
  }

  function handleKeydown(event) {
    const current = event.target.closest?.("[data-inspector-tab]");
    if (!current || !container.contains(current) || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const buttons = [...container.querySelectorAll("[data-inspector-tab]")];
    const index = buttons.indexOf(current);
    const nextIndex = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
      : (index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
    event.preventDefault();
    selectTab(buttons[nextIndex].dataset.inspectorTab);
    buttons[nextIndex].focus({ preventScroll: true });
  }

  function handleScroll() {
    if (pendingScroll) return;
    if (visibleResult) resultScroll = scrollContainer.scrollTop;
    else tabState().scrollTop = scrollContainer.scrollTop;
  }
  container.addEventListener("click", handleClick, true);
  container.addEventListener("keydown", handleKeydown);
  scrollContainer.addEventListener("scroll", handleScroll, { passive: true });
  refresh();
  return Object.freeze({
    refresh,
    selectTab,
    showResult() {
      if (!returnTab) objectScroll = scrollContainer.scrollTop;
      returnTab ??= activeTab;
      selectTab("analysis", true);
      updateVisibility();
    },
    returnToObject() {
      const tab = returnTab;
      returnTab = null;
      if (tab && !selectTab(tab, true)) selectTab("connections", true);
      updateVisibility();
      if (tab) tabState().scrollTop = scrollContainer.scrollTop = objectScroll;
    },
    dispose() {
      disposed = true;
      observer?.disconnect();
      summaryObserver?.disconnect();
      fallbackMeasure.cancel();
      observedSummary = null;
      inferenceDetails = null;
      canonicalDetails = null;
      pageState.clear();
      container.style?.removeProperty("--inspector-summary-height");
      container.removeEventListener("click", handleClick, true);
      container.removeEventListener("keydown", handleKeydown);
      scrollContainer.removeEventListener("scroll", handleScroll);
    }
  });
}
