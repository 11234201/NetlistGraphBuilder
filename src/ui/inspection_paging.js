import { escapeAttr } from "./html.js";

export const INSPECTION_ROW_PAGE_SIZE = 100;
export const INSPECTION_TARGET_PAGE_SIZE = 20;

export function clampInspectionPage(total, requested, size = INSPECTION_ROW_PAGE_SIZE) {
  return Math.min(Math.max(0, requested || 0), Math.max(0, Math.ceil(total / size) - 1));
}

export function getPage(items, group, pages, size) {
  const page = clampInspectionPage(items.length, pages[group], size);
  const start = page * size;
  return { page, start, items: items.slice(start, start + size) };
}

export function renderPager(total, group, page, size) {
  if (total <= size) return "";
  const start = page * size;
  return `<div class="inspection-pagination" aria-label="List pages" data-page-count="${Math.ceil(total / size)}" data-current-page="${page + 1}">
    <span>${start + 1}–${Math.min(start + size, total)} of ${total}</span>
    <button class="mini-button" type="button" data-inspection-page-group="${escapeAttr(group)}" data-inspection-page="${page - 1}"${page === 0 ? " disabled" : ""}>Previous</button>
    <button class="mini-button" type="button" data-inspection-page-group="${escapeAttr(group)}" data-inspection-page="${page + 1}"${start + size >= total ? " disabled" : ""}>Next</button>
  </div>`;
}

const bindings = new WeakMap();

export function openInspectionPage(list, page) {
  const panel = list.closest("[data-object-connections], [data-object-analysis], [data-object-attributes], [data-module-attribute-panel]");
  const command = bindings.get(panel)?.changePage;
  if (!command) throw Object.assign(new Error("Inspector list is unavailable"), { code: "UNAVAILABLE" });
  command(list.dataset.inspectionList, page - 1);
}

export function bindInspectionPages(panel, changePage, activate) {
  bindings.set(panel, { changePage, activate });
  panel.addEventListener("click", event => {
    const button = event.target.closest?.("[data-inspection-page-group]");
    if (button && panel.contains(button)) changePage(button.dataset.inspectionPageGroup, Number(button.dataset.inspectionPage));
  });
}

// Tab state belongs to this selection, not the DOM retained by an old panel.
export function updateInspectionPanel(panel, state, onPage) {
  const binding = bindings.get(panel);
  if (!binding) return;
  binding.onPage = onPage;
  binding.activate?.(state, !panel.hidden);
}

export function focusInspectionPage(panel, list) {
  if (!list?.getBoundingClientRect) return;
  const title = list.previousElementSibling;
  const target = title?.matches("summary,h3,h4") ? title : list;
  target.dataset.inspectionPageTitle = "";
  if (!target.matches("summary")) target.tabIndex = -1;
  target.focus({ preventScroll: true });
  const position = bindings.get(panel)?.onPage;
  if (position) position(target);
  else target.scrollIntoView({ block: "start", inline: "nearest" });
}
