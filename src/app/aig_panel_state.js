const inspectorTabs = ["connections", "analysis", "source"];
const validTab = tab => inspectorTabs.includes(tab) ? tab : "connections";
const validPage = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;

export function resetAigInspectorPages(inspector) {
  return { tab: validTab(inspector?.tab), page: 0 };
}

// Keep the active page in the existing archive field. Only inactive lists
// need a bookmark, and the bookmarks belong to one selected object.
export function selectAigInspectorTab(inspector, tab) {
  const next = validTab(tab);
  if (next === inspector.tab) return inspector;
  const otherPages = { ...inspector.otherPages, [inspector.tab]: inspector.page };
  const page = otherPages[next] ?? 0;
  delete otherPages[next];
  return { ...inspector, tab: next, page, otherPages };
}

function restoreInspector(saved, resetCi) {
  const inspector = resetAigInspectorPages(saved);
  if (!resetCi || inspector.tab !== "analysis") inspector.page = validPage(saved?.page);
  for (const tab of inspectorTabs) {
    if (tab === inspector.tab || (resetCi && tab === "analysis")) continue;
    const page = validPage(saved?.otherPages?.[tab]);
    if (page) (inspector.otherPages ??= {})[tab] = page;
  }
  const legacyCiPage = inspector.tab === "analysis" && inspector.page > 0 && saved?.ciExpanded === undefined;
  if (!resetCi && (saved?.ciExpanded === true || legacyCiPage)) inspector.ciExpanded = true;
  if (!resetCi && saved?.ciExpanded === false) inspector.ciExpanded = false;
  return inspector;
}

export function defaultPanels() {
  return { navigator: { tab: "design", type: "ports", query: "", analysisFilter: "all", sort: "name", page: 0 },
    inspector: resetAigInspectorPages(), analysis: { category: "reconvergence", type: "all", page: 0, detailPage: 0, selectedId: null } };
}
export function normalizePanels(value, { resetCi = false } = {}) {
  const defaults = defaultPanels();
  return { navigator: { ...defaults.navigator, ...value?.navigator }, inspector: restoreInspector(value?.inspector, resetCi),
    analysis: { ...defaults.analysis, ...value?.analysis } };
}
