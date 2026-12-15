import { analysisPagerTarget } from "./analysis_display.js";

const focusFields = ["aigFilter", "aigNavTab", "aigInspectorTab", "aigSelect", "aigCopy", "aigShowSelection",
  "aigAnalysisSelect", "aigAnalysisCategory", "aigAnalysisAction", "aigAnalysisSection", "aigPageTarget", "aigCiToggle",
  "listFilter", "listGo"];

export function createAigPanelInteractions({ document, navigatorHost, navigatorPanel, inspectorHost, onAction, onFilter, listViews }) {
  const hosts = [navigatorHost, inspectorHost];
  const filterValues = new Map();
  let composing = null, deferredNavigator;
  let lastNavigator = null, lastTarget = null, objectScroll = 0, relatedOrigin = null;

  function filter(event) {
    const input = event.target;
    const field = input.dataset.aigFilter;
    if (!field || event.isComposing || composing === input || !navigatorHost.contains(input)) return;
    if (!filterValues.has(field) || filterValues.get(field) === input.value) return;
    filterValues.set(field, input.value);
    onFilter(field, input.value);
  }

  for (const host of hosts) {
    host.addEventListener("click", (event) => {
      const action = event.target.closest("button, input, select");
      if (host === inspectorHost && action?.dataset.aigRelated !== undefined && !lastTarget?.resultId) {
        relatedOrigin = { list: action.closest("[data-aig-list]").dataset.aigList, key: action.dataset.aigAnalysisSelect };
      }
      if (action?.dataset.aigClear) onFilter(action.dataset.aigClear, "");
      else if (action && !action.disabled) onAction(action.dataset);
    });
    host.addEventListener("change", filter);
    host.addEventListener("input", (event) => { if (event.target.type === "search") filter(event); });
    host.addEventListener("compositionstart", (event) => {
      if ((event.target.dataset.aigFilter || event.target.dataset.listFilter !== undefined) &&
          navigatorHost.contains(event.target)) composing = event.target;
    });
    host.addEventListener("compositionend", (event) => {
      if (composing !== event.target) return;
      composing = null;
      filter(event);
      if (deferredNavigator) renderNavigator(deferredNavigator);
    });
    host.addEventListener("keydown", (event) => {
      const tab = event.target.closest('[role="tab"]');
      if (!tab || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const tabs = [...tab.parentElement.querySelectorAll('[role="tab"]')];
      const index = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
        : (tabs.indexOf(tab) + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
      tabs[index].focus();
      tabs[index].click();
    });
  }

  function replace(host, markup, lists, target) {
    const active = document.activeElement;
    const restore = host.contains(active) ? captureFocus(host, active) : null;
    listViews?.detach(host);
    host.innerHTML = markup;
    if (host === inspectorHost) host.scrollTop = 0;
    const positioned = listViews?.attach(host, lists, target);
    restore?.();
    return positioned;
  }
  function renderNavigator({ navigator, navigatorLists, target }) {
    if (composing && navigatorHost.contains(composing)) {
      deferredNavigator = { navigator, navigatorLists, target };
      return;
    }
    composing = null;
    deferredNavigator = undefined;
    if (navigatorPanel && (target.navigatorTab !== lastNavigator?.navigatorTab || target.category !== lastNavigator?.category)) {
      navigatorPanel.scrollTop = 0;
    }
    replace(navigatorHost, navigator, navigatorLists, target);
    lastNavigator = target;
    filterValues.clear();
    for (const input of navigatorHost.querySelectorAll("[data-aig-filter]")) filterValues.set(input.dataset.aigFilter, input.value);
  }
  function render({ navigator, navigatorLists, inspector, inspectorLists, target = {} }) {
    listViews?.prepare(target);
    if (navigator !== undefined) renderNavigator({ navigator, navigatorLists, target });
    const sameObject = lastTarget && target.objectId === lastTarget.objectId && target.scope === lastTarget.scope
      && target.inspectorTab === lastTarget.inspectorTab;
    const sameTarget = sameObject && target.resultId === lastTarget.resultId;
    if (inspector === undefined && (sameTarget || !Object.hasOwn(target, "resultId"))) return;
    if (!sameObject) { objectScroll = 0; relatedOrigin = null; }
    else if (!lastTarget.resultId && target.resultId) objectScroll = inspectorHost.scrollTop;
    const top = sameTarget ? inspectorHost.scrollTop : target.resultId ? 0 : objectScroll;
    const positioned = inspector !== undefined && replace(inspectorHost, inspector, inspectorLists, target);
    if (!positioned) inspectorHost.scrollTop = top;
    if (relatedOrigin && lastTarget?.resultId && !target.resultId) {
      listViews?.position(relatedOrigin.list, { key: relatedOrigin.key, focus: true });
      relatedOrigin = null;
    }
    lastTarget = target;
  }
  function reset() {
    listViews?.reset();
    composing = null;
    deferredNavigator = undefined;
    lastNavigator = null;
    lastTarget = null;
    objectScroll = 0;
    relatedOrigin = null;
    filterValues.clear();
    for (const host of hosts) host.replaceChildren();
  }
  return Object.freeze({ render, reset });
}

function captureFocus(host, active) {
  const field = focusFields.find((key) => active.dataset?.[key] !== undefined);
  if (!field) return null;
  const value = active.dataset[field];
  const listId = active.closest?.("[data-aig-list]")?.dataset.aigList;
  const matches = (element) => element.dataset[field] === value &&
    (!listId || element.closest("[data-aig-list]")?.dataset.aigList === listId);
  const ordinal = [...host.querySelectorAll("button, input, select")].filter(matches).indexOf(active);
  const start = active.selectionStart, end = active.selectionEnd;
  return () => {
    const controls = [...host.querySelectorAll("button, input, select")];
    const candidates = controls.filter(matches);
    let target = field === "aigPageTarget" ? analysisPagerTarget(candidates, ordinal) : candidates[ordinal] || candidates[0];
    if (!target && field === "aigAnalysisAction") {
      if (value === "reveal") target = host.querySelector('[data-aig-analysis-select][aria-current="true"]');
      if (value === "clear-filter") target = controls.find(element => element.dataset.aigFilter === "structureType");
    }
    if (!target && field === "aigShowSelection") target = controls.find((element) => element.dataset.aigSelect === value);
    target ||= host.querySelector('[role="tab"][aria-selected="true"]');
    target ||= controls.find((element) => element.dataset.aigAnalysisAction === "locate");
    target?.focus({ preventScroll: field !== "aigAnalysisCategory" && value !== "reveal" });
    if (target?.type === "search" && start !== null) target.setSelectionRange(start, end);
  };
}
