// Each pane retains only the inputs and markup of its current page. Progress
// and detail jobs do not invalidate a navigator that still shows the same list.
function currentPage(previous, inputs, build) {
  if (previous?.inputs.length === inputs.length && inputs.every((value, i) => value === previous.inputs[i])) return previous;
  return { inputs, markup: build() };
}

function navigatorInputs(panel, { selectedId, structure, fanoutThreshold }) {
  switch (panel.tab) {
    case "analysis": return [structure.query, structure.status, structure.error, structure.selectedId,
      structure.category, structure.type, structure.page];
    case "objects": return [selectedId, fanoutThreshold, panel.page, panel.type, panel.query, panel.analysisFilter, panel.sort];
    case "names": return [panel.nameQuery, panel.page];
    case "path": return [];
    default: return [fanoutThreshold];
  }
}

function inspectorInputs(panel, { structure, fanoutThreshold }) {
  if (structure.selectedId) return [structure.query, structure.status, structure.detail, structure.detailStatus,
    structure.detailError, structure.detailSection, structure.detailPage, structure.detailPages, structure.resultRelatedPages];
  if (panel.tab === "analysis") return [panel.tab, panel.page, panel.ciExpanded, fanoutThreshold,
    structure.query, structure.status, structure.objectRelatedPages];
  return [panel.tab, panel.page];
}

export function createAigPanelDisplay(commit) {
  let navigator, inspector;
  return (workspace, panels, options, presenter) => {
    const nav = panels.navigator, details = panels.inspector;
    const objectId = options.selectedId, resultId = options.structure.selectedId;
    const list = currentPage(navigator, [workspace, nav.tab, ...navigatorInputs(nav, options)],
      () => presenter.navigator(workspace, { ...nav, ...options }));
    const detail = currentPage(inspector, [workspace, objectId, resultId, ...inspectorInputs(details, options)],
      () => presenter.inspector(workspace, { ...details, ...options }));
    commit({
      navigator: list.markup === navigator?.markup ? undefined : list.markup,
      inspector: detail.markup === inspector?.markup ? undefined : detail.markup,
      target: { objectId, resultId, scope: workspace.analysisScopeId, inspectorTab: details.tab,
        navigatorTab: nav.tab, category: nav.tab === "analysis" ? options.structure.category : null }
    });
    navigator = list;
    inspector = detail;
  };
}
