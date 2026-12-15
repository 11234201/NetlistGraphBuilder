import { escapeAttr as attr, escapeHtml as html } from "./html.js";

const mounts = new WeakMap();
const observers = new WeakMap();

export function continuousListAt(host) {
  return mounts.get(host);
}
export function disposeContinuousLists(container) {
  mounts.get(container)?.destroy();
  for (const host of container.querySelectorAll("[data-continuous-list]")) mounts.get(host)?.destroy();
}

export function trackList(host, controller) {
  const doc = host.ownerDocument;
  let tracker = observers.get(doc);
  if (!tracker) {
    const hosts = new Set();
    const observer = new MutationObserver(records => {
      if (!records.some(r => r.removedNodes.length)) return;
      for (const element of hosts) if (!element.isConnected) mounts.get(element)?.destroy();
    });
    observer.observe(doc.body, { childList: true, subtree: true });
    tracker = { hosts, observer };
    observers.set(doc, tracker);
  }
  mounts.set(host, controller);
  tracker.hosts.add(host);
  return () => {
    mounts.delete(host);
    tracker.hosts.delete(host);
    if (!tracker.hosts.size) {
      tracker.observer.disconnect();
      observers.delete(doc);
    }
  };
}

export function scrollParent(host) {
  for (let el = host.parentElement; el; el = el.parentElement) {
    if (getComputedStyle(el).overflowY.match(/auto|scroll/) && !el.matches(".connection-table-wrap")) return el;
  }
  return host.ownerDocument.scrollingElement;
}

function fixedArea(host, root) {
  const selector = ".panel-tabs,.inspector-tabs,.aig-inspector-context,.aig-panel-tabs,.aig-object-filters,.aig-structure-details > .inspector-object-header,[data-list-sticky]";
  let height = 0;
  for (const element of root.querySelectorAll(selector)) {
    if (!element.offsetHeight || element.closest(".aig-inspector-context") !== null && !element.matches(".aig-inspector-context")) continue;
    if (!(element.compareDocumentPosition(host) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
    const style = getComputedStyle(element);
    if (style.position === "sticky") height = Math.max(height, (parseFloat(style.top) || 0) + element.offsetHeight);
  }
  return Math.min(height, Math.max(0, root.clientHeight - 100));
}

export function createSurface(host, root, options) {
  const { tag = "div", className = "", label, textAt, placeholder, header = "", footer = true,
    revealLabel = "Show selection", selectedIndex = -1 } = options;
  const table = tag === "table";
  const kind = table ? "table" : tag === "ul" ? "ul" : "div";
  const tools = textAt || selectedIndex >= 0 || options.categories;
  const categories = options.categories;
  const choices = categories ? `<select data-list-category aria-label="${attr(categories.label)}"><option value="">All</option>${
    categories.values.map(([value, name]) => `<option value="${attr(value)}">${html(name)}</option>`).join("")
  }</select>` : "";
  const filter = textAt ? `<input type="search" data-list-filter aria-label="Filter ${attr(label)}" placeholder="${attr(placeholder || "Filter " + label)}" autocomplete="off">
    <button type="button" data-list-clear hidden aria-label="Clear filter">×</button>` : "";
  host.dataset.continuousList = options.ref || label;
  host.innerHTML = `${tools ? `<div class="list-tools">${choices}${filter}<button type="button" data-list-reveal hidden>${html(revealLabel)}</button></div>` : ""}
    <div class="list-box"><${kind} class="continuous-rows ${attr(className)}" aria-label="${attr(label)}"${kind === "div" ? ' role="list"' : ""}>${table ? header + "<tbody></tbody>" : ""}</${kind}></div>
    <div class="list-empty" hidden>No matches</div>
    ${footer ? `<div class="list-foot" hidden><span data-list-range></span><label>Go to <input type="text" inputmode="numeric" data-list-go aria-label="Go to ${attr(label)} row" placeholder="#"></label></div>` : ""}
    <div class="list-note" role="status" hidden><span></span><button type="button" data-list-retry hidden>Retry</button></div>`;
  const find = selector => host.querySelector(selector);
  const box = find(".list-box"), rows = table ? find("tbody") : find(".continuous-rows");
  const head = find("thead"), toolsBar = find(".list-tools"), foot = find(".list-foot");
  const note = find(".list-note"), retry = find("[data-list-retry]");
  const range = find("[data-list-range]"), empty = find(".list-empty");
  const reveal = find("[data-list-reveal]"), input = find("[data-list-filter]"), clear = find("[data-list-clear]");
  const go = find("[data-list-go]");
  let inset = 0, paddingTop = 0, paddingBottom = 0;
  function resize() {
    const style = getComputedStyle(root);
    paddingTop = parseFloat(style.paddingTop) || 0;
    paddingBottom = parseFloat(style.paddingBottom) || 0;
    inset = fixedArea(host, root);
    host.style.setProperty("--list-top", inset + "px");
    host.style.setProperty("--list-head", inset + (toolsBar?.offsetHeight || 0) + "px");
    box.classList.toggle("list-wide", box.scrollWidth > box.clientWidth + 1);
  }
  function metrics() {
    const fixed = paddingTop + inset + (toolsBar?.offsetHeight || 0) + (head?.offsetHeight || 0);
    // DOMRect reflects CSS zoom. scrollTop and offsetHeight use local pixels.
    const zoom = root.currentCSSZoom || 1;
    const top = root.getBoundingClientRect().top + (root.clientTop + fixed) * zoom;
    const y = (top - rows.getBoundingClientRect().top) / zoom;
    const height = Math.max(1, root.clientHeight - fixed - paddingBottom - (foot?.offsetHeight || 0));
    return { y, height, top, zoom };
  }
  function noteText(message, failed = false) {
    note.hidden = !message;
    note.firstElementChild.textContent = message;
    retry.hidden = !failed;
  }
  function status({ start, end, total }, count, showReveal, fullHeight, height) {
    const hideEmpty = !!total || !count;
    if (empty.hidden !== hideEmpty) empty.hidden = hideEmpty;
    if (reveal && reveal.hidden === showReveal) reveal.hidden = !showReveal;
    if (clear && clear.hidden === !!input.value) clear.hidden = !input.value;
    if (foot) {
      const hideFoot = !total || (fullHeight <= height + foot.offsetHeight && !input?.value && !options.filter);
      if (foot.hidden !== hideFoot) foot.hidden = hideFoot;
      const first = Math.min(start + 1, total);
      const text = total ? (first + "–" + Math.max(end, first) + " / " + total) : "";
      if (range.textContent !== text) range.textContent = text;
      const title = total + " / " + count + " " + label;
      if (range.title !== title) range.title = title;
    }
  }
  return { rows, input, clear, go, retry, reveal, status, metrics, resize, noteText, toolsBar, category: find("[data-list-category]") };
}

function parseRow(parent, markup) {
  if (markup?.nodeType === 1) return markup;
  const wrapper = parent.ownerDocument.createElement(parent.tagName);
  wrapper.innerHTML = markup;
  if (wrapper.children.length !== 1) throw new Error("Expected one root element per list row");
  return wrapper.firstElementChild;
}

export function buildRow(parent, options, index, pos, total) {
  const { renderRow, rowNumber = i => i + 1, numbers = true } = options;
  const row = parseRow(parent, renderRow(index));
  row.dataset.listIndex = String(index);
  row.dataset.listPosition = String(pos);
  if (numbers) (row.cells?.[0] || row).dataset.rowNumber = String(rowNumber(index));
  if (parent.tagName === "TBODY") {
    row.setAttribute("aria-rowindex", String(pos + 2));
    parent.parentElement.setAttribute("aria-rowcount", String(total + 1));
  } else {
    if (row.tagName === "DIV" && !row.hasAttribute("role")) row.setAttribute("role", "listitem");
    row.setAttribute("aria-posinset", String(pos + 1));
    row.setAttribute("aria-setsize", String(options.setSize?.() ?? total));
  }
  if (!row.matches("button,a,input,[tabindex]") && !row.querySelector("button:not(:disabled),a,input,summary,[tabindex]")) row.tabIndex = 0;
  return row;
}
