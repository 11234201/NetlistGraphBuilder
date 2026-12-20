import { mountContinuousList } from "./continuous_list.js";
import { escapeHtml } from "./html.js";

// Search and the endpoint picker share the same bounded DOM. The surrounding
// scroll container belongs to the popup or to the whole Path editor.
export function createQueryList({ host, label, estimate, renderRow, onFailure, onVisible, empty, scrollRoot = host }) {
  let list, sequence, progress, windowHost, frame, lastRange, count, lastScroll;
  const win = host.ownerDocument?.defaultView;
  function clear() {
    list?.destroy();
    if (frame != null) win?.cancelAnimationFrame?.(frame);
    frame = list = progress = windowHost = sequence = lastRange = count = null;
    lastScroll = 0;
    host.innerHTML = "";
  }
  function showRange({ start, end }, visible) {
    // Pair each range with the scroll position measured for that paint.
    // The thumb can move again before this frame's continuation runs.
    lastRange = { start, end, visible, scroll: scrollRoot.scrollTop };
    onVisible?.(visible);
    if (!sequence?.show || !win?.requestAnimationFrame || frame != null) return;
    frame = win.requestAnimationFrame(() => {
      frame = null;
      if (!lastRange || host.hidden) return;
      // Appending can repaint the same visible range. Only a new scroll
      // requests another batch, even when a Provider sends a tiny page.
      const moved = lastScroll !== lastRange.scroll;
      lastScroll = lastRange.scroll;
      sequence?.show(lastRange.start, lastRange.end, moved);
    });
  }
  function status() {
    if (!progress) return;
    const message = sequence.status;
    const retry = sequence.retryable;
    const manual = sequence.more && scrollRoot.scrollHeight - scrollRoot.scrollTop <= scrollRoot.clientHeight + 1;
    progress.hidden = !message;
    if (sequence.restartable) {
      progress.innerHTML = escapeHtml(message) + '<button class="mini-button" type="button" data-query-restart>Retry</button>';
      return;
    }
    progress.innerHTML = escapeHtml(message || "") + (!retry && !manual ? "" :
      '<button class="mini-button" type="button" data-query-resume>' + (retry ? "Retry" : "Load more") + "</button>");
  }
  function update(rows, changed = false) {
    if (rows !== sequence || !windowHost) {
      clear();
      sequence = rows;
      if (!host.ownerDocument?.createElement) {
        const first = Array.from({ length: Math.min(rows.length, 20) }, (_, i) => renderRow(i, rows.at(i)));
        host.innerHTML = (first.join("") || (rows.status ? "" : empty())) + escapeHtml(rows.status || "");
        return;
      }
      windowHost = host.ownerDocument.createElement("div");
      progress = host.ownerDocument.createElement("div");
      progress.className = "query-progress";
      progress.setAttribute("role", "status");
      host.append(windowHost, progress);
    }
    if (!rows.length) windowHost.innerHTML = rows.loading || rows.retryable || rows.partial ? "" : empty();
    else if (!list) {
      windowHost.replaceChildren();
      list = mountContinuousList(windowHost, {
        label, count: rows.length, tag: "div", numbers: false, footer: !rows.show, scrollRoot,
        estimate, onError: ({ error, start, end }) => onFailure(error, start, end), onRange: showRange,
        keyAt: i => String(i),
        setSize: () => rows.more || rows.loading || rows.partial || rows.retryable ? -1 : rows.length,
        renderRow(i) {
          const row = rows.at(i);
          return row ? renderRow(i, row) : '<div class="details-empty" data-query-loading>Loading…</div>';
        }
      });
    } else if (changed) {
      if (count === rows.length) {
        const active = host.ownerDocument.activeElement;
        const index = windowHost.contains(active) && active.hasAttribute("data-query-loading")
          ? Number(active.dataset.listIndex) : -1;
        list.refresh();
        if (index >= 0 && rows.at(index) && host.ownerDocument.activeElement === windowHost) list.goTo(index);
      } else list.setCount(rows.length);
    }
    count = rows.length;
    status();
  }
  return {
    clear, update, resume: () => sequence?.resume?.(),
    goTo(index, focus = false) { list?.goTo(index, { focus }); },
    get visible() {
      if (!list) return { start: 0, end: sequence?.length || 0 };
      return lastRange?.scroll === scrollRoot.scrollTop ? lastRange?.visible : null;
    },
    reveal(index) {
      const range = this.visible;
      if (!range || index < range.start || index >= range.end) list?.goTo(index, { focus: false });
    },
    get step() { return Math.max(1, (lastRange?.end - lastRange?.start) || Math.floor(scrollRoot.clientHeight / estimate) || 1); }
  };
}
