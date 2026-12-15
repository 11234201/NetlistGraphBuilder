import { mountContinuousList } from "./continuous_list.js";

// These bookmarks stay in the mounted workbench. Only the logical page is
// projected back to the existing panel fields for an eventual archive.
export function createAigListViews({ readPanels, clearFilter, reportFailure }) {
  const bookmarks = new Map(), mounted = new Map();

  function bookmark(list) {
    let mark = bookmarks.get(list.id);
    if (!mark || mark.criteria !== list.criteria) {
      mark = { criteria: list.criteria, filter: list.filter, state: {} };
      bookmarks.set(list.id, mark);
    } else if (mark.filter !== list.filter) {
      if (!mark.filter) mark.beforeFilter = mark.state;
      mark.state = !list.filter && mark.beforeFilter ? mark.beforeFilter : { index: 0 };
      if (!list.filter) delete mark.beforeFilter;
      mark.filter = list.filter;
    }
    return mark;
  }

  function position(id, { page, index, focus = false } = {}) {
    const current = mounted.get(id);
    if (!current) return;
    if (page != null) return current.controller.openPage(page);
    const target = index ?? current.list.selectedIndex;
    if (target >= 0) current.controller.goTo(target, { focus });
  }
  function attach(host, lists, target) {
    for (const list of lists) {
      const container = host.querySelector(`[data-aig-list="${list.id}"]`);
      const mark = bookmark(list);
      const record = { host, list };
      mounted.set(list.id, record);
      function onError({ error, start, end }) {
        if (mounted.get(list.id) !== record || mark.failed) return;
        mark.failed = true;
        reportFailure(error, { list: list.id, group: list.ref, start, end,
          objectId: target.objectId, resultId: target.resultId });
      }
      record.controller = mountContinuousList(container, {
        ...list, state: mark.state, onError,
        onRange() { mark.failed = false; },
        onPage(page) {
          if (mounted.get(list.id) === record) readPanels().navigator.page = page;
        },
        onMissingNumber(number) {
          clearFilter(list.filterField);
          position(list.id, { index: number - 1, focus: true });
        }
      });
    }
  }
  function detach(host) {
    for (const [id, record] of mounted) {
      if (host && record.host !== host) continue;
      mounted.delete(id);
      record.controller?.destroy();
    }
  }
  return { attach, detach, position, reset() { detach(); bookmarks.clear(); } };
}
