import { analysisRange } from "./analysis_display.js";
import { continuousListAt, mountContinuousList } from "./continuous_list.js";

export const NETLIST_ANALYSIS_PAGE_SIZE = 12;
const mounted = new WeakMap();

// The read-only HTML projection has no live scrollport. Preserve a bounded
// command slice for non-browser consumers without manufacturing controls.
export function resultHost(host, record, group, items, render) {
  if (host.getBoundingClientRect) return '<div data-recon-list="' + group + '"></div>';
  const { start, end, page } = analysisRange(items.length, record.pages[group], NETLIST_ANALYSIS_PAGE_SIZE);
  if (items.length <= NETLIST_ANALYSIS_PAGE_SIZE) return items.map(render).join("");
  return `<div data-recon-page="${group}" data-current-page="${page + 1}">${items.slice(start, end).map(render).join("")}</div>`;
}

export function positionReconvergence(host, group, index, focus = false) {
  const view = host.querySelector('[data-recon-list="' + group + '"]');
  return continuousListAt(view)?.goTo(index, { focus });
}

export function attachResults(host, record, group, items, config) {
  const target = host.querySelector('[data-recon-list="' + group + '"]');
  if (!target) return;
  const previous = mounted.get(target);
  if (previous?.record === record && previous.items === items && previous.state === record.listStates?.[group]) {
    if (previous.selected !== record.selected) {
      previous.selected = record.selected;
      continuousListAt(target)?.setSelection(config.selectedIndex ?? -1);
      for (const row of target.querySelectorAll("[data-recon-result]")) {
        row.setAttribute("aria-pressed", String(row.dataset.reconResult === record.selected));
      }
    }
    return;
  }
  const state = (record.listStates ??= {})[group] ??= {};
  const focused = target.contains(target.ownerDocument.activeElement);
  const index = config.selectedIndex;
  const controller = mountContinuousList(target, {
    ...config, state, ref: "analysis-" + group, pageSize: NETLIST_ANALYSIS_PAGE_SIZE,
    count: items.length, page: record.pages[group], numbers: items.length > 1,
    renderRow: i => config.render(items[i]), keyAt: i => items[i].id ?? items[i],
    onPage: () => { record.pages[group] = Math.floor(state.index / NETLIST_ANALYSIS_PAGE_SIZE); },
    onError: event => record.onListError?.(event)
  });
  mounted.set(target, { record, items, selected: record.selected, state });
  if (focused && index >= 0) {
    const active = target.querySelector('[aria-pressed="true"]');
    if (active) active.focus({ preventScroll: true });
    else controller.goTo(index);
  }
}
