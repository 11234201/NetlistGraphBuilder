import { analysisRange, panelPage } from "./analysis_display.js";
import { escapeAttr, escapeHtml } from "./html.js";

import { AIG_PANEL_PAGE_SIZE } from "./aig_navigator_rows.js";
export { AIG_PANEL_PAGE_SIZE };

// Keep the full row reader separate from the panel template. Standalone HTML
// consumers can still request a bounded slice without mounting a controller.
export function aigList(options, list) {
  const { tag = "div", className = "", header = "", count, page = 0, pageSize = AIG_PANEL_PAGE_SIZE } = list;
  if (options.lists) {
    options.lists.push({ pageSize, ...list });
    return `<div data-aig-list="${escapeAttr(list.id)}"></div>`;
  }
  if (list.folded) return "";
  const { start, end } = analysisRange(count, page, pageSize);
  const rows = Array.from({ length: end - start }, (_, offset) => list.renderRow(start + offset)).join("");
  return `<${tag} class="${escapeAttr(className)}" data-aig-total="${count}">${header}` +
    (tag === "table" ? `<tbody>${rows}</tbody>` : rows) + `</${tag}>`;
}

export function aigTabs(field, name, entries, current) {
  return `<div class="aig-panel-tabs" role="tablist" aria-label="${escapeAttr(name)}">${entries.map(([id, label]) =>
    `<button type="button" role="tab" data-aig-${field}="${id}" aria-selected="${current === id}"${current === id ? ' class="is-active"' : ""}>${escapeHtml(label)}</button>`).join("")}</div>`;
}

export function aigFilter(name, label, entries, selected) {
  const style = name === "structureType" ? ' class="aig-analysis-filter"' : "";
  return `<label${style}>${escapeHtml(label)} <select data-aig-filter="${name}">${entries.map(([value, text]) =>
    `<option value="${value}"${value === selected ? " selected" : ""}>${escapeHtml(text)}</option>`).join("")}</select></label>`;
}

function navigatorInputs(panel, { selectedId, structure, fanoutThreshold, mappingIndex }) {
  switch (panel.tab) {
    case "analysis": return [structure.query, structure.status, structure.error, structure.selectedId,
      structure.category, structure.type];
    case "objects": return [selectedId, fanoutThreshold, panel.type, panel.query, panel.analysisFilter, panel.sort];
    case "names": return [panel.nameQuery, selectedId, mappingIndex];
    case "path": return [];
    default: return [fanoutThreshold];
  }
}

function inspectorInputs(panel, { structure, fanoutThreshold, connectionDirection }) {
  if (structure.selectedId) return [structure.query, structure.status, structure.detail, structure.detailStatus,
    structure.detailError, structure.detailSection];
  if (panel.tab === "analysis") return [panel.tab, panel.ciExpanded, fanoutThreshold,
    structure.query, structure.status];
  return [panel.tab, panel.tab === "connections" && connectionDirection];
}

export function createAigPanelDisplay(commit) {
  let navigator, inspector;
  const project = (previous, inputs, render) => panelPage(previous, inputs, () => {
    const lists = [];
    const html = render(lists);
    return { html, lists };
  });
  const changed = (next, previous) => next !== previous &&
    (next.markup.lists.length || next.markup.html !== previous?.markup.html);
  return (workspace, panels, options, presenter) => {
    const nav = panels.navigator, details = panels.inspector;
    const objectId = options.selectedId, resultId = options.structure.selectedId;
    const withLists = (panel, lists) => ({ ...panel, ...options, lists, structure: { ...options.structure, lists } });
    const list = project(navigator, [workspace, nav.tab, ...navigatorInputs(nav, options)],
      lists => presenter.navigator(workspace, withLists(nav, lists)));
    const detail = project(inspector, [workspace, objectId, resultId, options.mappingIndex, details.mapping?.id, ...inspectorInputs(details, options)],
      lists => presenter.inspector(workspace, withLists(details, lists)));
    commit({
      navigator: changed(list, navigator) ? list.markup.html : undefined,
      navigatorLists: list.markup.lists,
      inspector: changed(detail, inspector) ? detail.markup.html : undefined,
      inspectorLists: detail.markup.lists,
      target: { objectId, resultId, scope: workspace.analysisScopeId, inspectorTab: details.tab,
        direction: details.tab === "connections" ? options.connectionDirection : null,
        navigatorTab: nav.tab, category: nav.tab === "analysis" ? options.structure.category : null }
    });
    navigator = list;
    inspector = detail;
  };
}
