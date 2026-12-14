import { escapeAttr } from "./html.js";
import { analysisRange } from "./analysis_display.js";

export const INSPECTION_ROW_PAGE_SIZE = 100;
export const INSPECTION_TARGET_PAGE_SIZE = 20;

export function clampInspectionPage(total, requested) {
  return analysisRange(total, requested, INSPECTION_ROW_PAGE_SIZE).page;
}

export function getPage(items, group, pages, size = INSPECTION_ROW_PAGE_SIZE) {
  const { page, pages: count, start, end } = analysisRange(items.length, pages[group], size);
  const pager = count === 1 ? "" : `<div class="inspection-pagination" aria-label="List pages" data-page-count="${count}" data-current-page="${page + 1}">
    <span>${start + 1}–${end} of ${items.length}</span>
    <button class="mini-button" type="button" data-inspection-page-group="${escapeAttr(group)}" data-inspection-page="${page - 1}"${page === 0 ? " disabled" : ""}>Previous</button>
    <button class="mini-button" type="button" data-inspection-page-group="${escapeAttr(group)}" data-inspection-page="${page + 1}"${end === items.length ? " disabled" : ""}>Next</button>
  </div>`;
  return { start, items: items.slice(start, end), pager };
}

const bindings = new WeakMap();

export function openInspectionPage(list, page) {
  const panel = list?.closest("[data-object-connections], [data-object-analysis], [data-object-attributes], [data-module-attribute-panel]");
  const command = bindings.get(panel)?.changePage;
  if (!command || panel.hidden || list.isConnected === false) throw Object.assign(new Error("Inspector list is unavailable"), { code: "UNAVAILABLE" });
  command(list, page - 1, true);
}

export function bindInspectionPages(panel, changePage, activate) {
  bindings.set(panel, { changePage, activate });
  panel.addEventListener("click", event => {
    const button = event.target.closest?.("[data-inspection-page-group]");
    if (button && panel.contains(button)) changePage(button.closest("[data-inspection-list]"), Number(button.dataset.inspectionPage));
  });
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

export function focusInspectionPage(panel, list, direction = 0) {
  if (panel.hidden || list?.isConnected === false || !list?.getBoundingClientRect) return;
  const buttons = direction ? [...list.querySelectorAll(":scope > [data-current-page] > button:enabled")] : [];
  const control = buttons.find(button => Math.sign(Number(button.dataset.inspectionPage) -
    (Number(button.parentElement.dataset.currentPage) - 1)) === direction) || buttons[0];
  const title = list.previousElementSibling;
  const target = !control && title?.matches("summary,h3,h4") ? title : list;
  if (!control) {
    target.dataset.inspectionPageTitle = "";
    if (!target.matches("summary")) target.tabIndex = -1;
  }
  (control || target).focus({ preventScroll: true });
  const position = bindings.get(panel)?.onPage;
  if (position) position(target);
  else target.scrollIntoView({ block: "start", inline: "nearest" });
}
