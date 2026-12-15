import { escapeAttr } from "./html.js";
import { analysisRange } from "./analysis_display.js";

export const INSPECTION_ROW_PAGE_SIZE = 100;
export const INSPECTION_TARGET_PAGE_SIZE = 20;

export function clampInspectionPage(total, requested) {
  return analysisRange(total, requested, INSPECTION_ROW_PAGE_SIZE).page;
}

// Static consumers can ask for one bounded text snapshot. Live workbench
// lists register their own position callbacks and never need action markup.
export function getPage(items, group, pages, size = INSPECTION_ROW_PAGE_SIZE) {
  const { page, pages: count, start, end } = analysisRange(items.length, pages[group], size);
  const pager = count === 1 ? "" : `<span data-inspection-snapshot="${escapeAttr(group)}" data-current-page="${page + 1}">${start + 1}–${end} of ${items.length}</span>`;
  return { start, items: items.slice(start, end), pager };
}

const bindings = new WeakMap();

export function openInspectionPage(list, page, { remote = true } = {}) {
  const panel = list?.closest("[data-object-connections], [data-object-analysis], [data-object-attributes], [data-module-attribute-panel]");
  const command = bindings.get(panel)?.changePage;
  if (!command || panel.hidden || list.isConnected === false) throw Object.assign(new Error("Inspector list is unavailable"), { code: "UNAVAILABLE" });
  command(list, page - 1, remote);
}

export function bindInspectionPages(panel, changePage, activate) {
  bindings.set(panel, { changePage, activate });
}

// Tab state belongs to this selection, not the DOM retained by an old panel.
export function updateInspectionPanel(panel, state, onPage) {
  const binding = bindings.get(panel);
  if (!binding) return;
  binding.onPage = onPage;
  const visible = !panel.hidden;
  if (binding.state === state && binding.visible === visible) return;
  binding.activate?.(state, visible);
  binding.state = state;
  binding.visible = visible;
}

export function focusInspectionPage(panel, list) {
  if (panel.hidden || list?.isConnected === false || !list?.getBoundingClientRect) return;
  const title = list.previousElementSibling;
  const target = title?.matches("summary,h3,h4") ? title : list;
  target.dataset.inspectionPageTitle = "";
  if (!target.matches("summary")) target.tabIndex = -1;
  target.focus({ preventScroll: true });
  const position = bindings.get(panel)?.onPage;
  if (position) position(target);
  else target.scrollIntoView({ block: "start", inline: "nearest" });
}
