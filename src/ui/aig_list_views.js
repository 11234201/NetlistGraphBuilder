import { mountContinuousList } from "./continuous_list.js";

// These bookmarks stay in the mounted workbench. Only the logical page is
// projected back to the existing panel fields for an eventual archive.
export function createAigListViews({ readPanels, clearFilter, reportFailure }) {
  const bookmarks = new Map(), mounted = new Map();

  function prepare(target) {
    for (const [id, mark] of bookmarks) {
      if ((mark.analysis && mark.scope !== target.scope) ||
        (mark.owner && mark.criteria !== target[mark.owner])) bookmarks.delete(id);
    }
  }
  function bookmark(list, target) {
    let mark = bookmarks.get(list.id);
    if (!mark || mark.criteria !== list.criteria) {
      const owner = list.related ? (target.resultId ? "resultId" : "objectId")
        : list.ref === "analysis-details" ? "resultId" : null;
      const state = list.ref === "analysis-results" && mark ? { query: mark.state.query } : {};
      mark = { criteria: list.criteria, filter: list.filter, state, owner,
        analysis: list.ref.startsWith("analysis-"), scope: target.scope };
      bookmarks.set(list.id, mark);
    } else if (mark.filter !== list.filter) {
      if (!mark.filter) mark.beforeFilter = mark.state;
      mark.state = !list.filter && mark.beforeFilter ? mark.beforeFilter : { index: 0 };
      if (!list.filter) delete mark.beforeFilter;
      mark.filter = list.filter;
    }
    return mark;
  }

  function projectPage(list, mark, page) {
    const { analysis, navigator } = readPanels();
    // Built-in text filters are transient. The old archive always refers
    // to the unfiltered sequence, unlike the UI command's current page.
    const original = Math.floor(mark.state.index / list.pageSize);
    if (list.ref === "navigator") navigator.page = page;
    else if (list.ref === "analysis-results") analysis.page = original;
    else if (list.ref === "analysis-details") {
      if (analysis.detailSection && analysis.detailSection !== list.section) {
        (analysis.detailPages ??= {})[list.section] = original;
      } else analysis.detailPage = original;
    } else if (list.related) {
      const field = mark.owner === "resultId" ? "resultRelatedPages" : "objectRelatedPages";
      (analysis[field] ??= {})[list.category] = original;
    }
  }

  function position(id, { page, index, key, focus = false } = {}) {
    const current = mounted.get(id);
    if (!current) return;
    if (page != null) return current.controller.openPage(page);
    const target = key === undefined ? index ?? current.list.selectedIndex : current.list.findKey?.(key);
    if (target >= 0) current.controller.goTo(target, { focus });
  }
  function attach(host, lists, target) {
    const entries = lists.map(list => ({ list, mark: bookmark(list, target) }));
    // Sibling sections share one scrollport. Only its last visible anchor
    // may move the viewport, including when a union adds new related rows.
    const anchor = entries.find(({ mark }) => (!mark.owner || mark.visible) && mark.state.index > 0) ??
      entries.find(({ list, mark }) => list.page > 0 && mark.state.index == null);
    for (const { list, mark } of entries) {
      const container = host.querySelector(`[data-aig-list="${list.id}"]`);
      const record = { host, list };
      mounted.set(list.id, record);
      function onError({ error, start, end }) {
        if (mounted.get(list.id) !== record || mark.failed) return;
        mark.failed = true;
        reportFailure(error, { list: list.id, group: list.ref, start, end,
          objectId: target.objectId, resultId: target.resultId });
      }
      record.controller = mountContinuousList(container, {
        ...list, state: mark.state, onError, restore: anchor?.list === list,
        onRange({ start, total }) { mark.failed = false; mark.visible = start > 0 && start < total; },
        onPage(page) {
          if (mounted.get(list.id) === record) projectPage(list, mark, page);
        },
        onMissingNumber(number) {
          clearFilter(list.filterField);
          position(list.id, { index: number - 1, focus: true });
        }
      });
    }
    return !!anchor;
  }
  function detach(host) {
    for (const [id, record] of mounted) {
      if (host && record.host !== host) continue;
      mounted.delete(id);
      record.controller?.destroy();
    }
  }
  return { prepare, attach, detach, position, reset() { detach(); bookmarks.clear(); } };
}
