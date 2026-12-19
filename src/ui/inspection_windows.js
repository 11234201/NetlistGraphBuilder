import { escapeAttr, escapeHtml } from "./html.js";
import { mountContinuousList } from "./continuous_list.js";
import { registerListProvider, registerDisclosureProvider } from "./list_registry.js";
import { bindInspectionPages, focusInspectionPage, INSPECTION_ROW_PAGE_SIZE } from "./inspection_paging.js";
import { childLists, inspectionMatches, inspectionRowKey, inspectionText, pageChildren } from "./inspection_model.js";

// Small details keep their native disclosure and individual target links.
// Larger mappings and groups use the same scrolling surface as their parent.
const INLINE_BITS = 16;
const INLINE_TARGETS = 2;
const INLINE_ROWS = 8;

function childAt(table, index, ref) {
  const groups = childLists(table, index);
  if (ref.startsWith("bit-peers:") && !table.ref.startsWith("connection-bits:")) {
    const bits = groups.find(child => child.type === "bits");
    const bit = Number(ref.split(":")[2]);
    const target = bits && childLists(bits, bit).find(child => child.ref === ref);
    // A compact mapping is already visible inside its parent row.
    return target && { ...target, parent: table.ref, index, key: bits.key + target.key };
  }
  return groups.find(child => child.ref === ref);
}

function detailTable(child, render) {
  const bits = child.type === "bits";
  const label = child.label + " · " + (bits ? "Bit mapping" : child.type);
  return { ...child, label, tag: bits ? "table" : "div",
    header: bits ? "<thead><tr><th>Net</th><th>Connected</th></tr></thead>" : "",
    className: bits ? "connection-table connection-bit-mapping-table" : "inspection-target-list",
    renderRow(i, context) {
      return bits ? render.bits(child.rows[i], i, context, child.ref.split(":")[1])
        : `<div class="inspection-target">${render.targets(child.rows[i])}</div>`;
    } };
}

function rowContext(table, index, view, expanded, render) {
  const { query } = view;
  function matched(items) {
    if (!query) return "";
    const count = inspectionMatches(items, query)?.length;
    return count ? count + " / " : "";
  }
  return {
    expanded: (id, row) => expanded.get(id) === inspectionRowKey(row, id),
    bitLabel(items) {
      const prefix = matched(items);
      return prefix || items.length > INLINE_BITS ? " (" + prefix + items.length + ")" : "";
    },
    links(items, ref) {
      if (items.length <= INLINE_TARGETS) {
        return items.map(item => render.targets(item)).join('<span class="selection-link-separator">, </span>');
      }
      const child = childAt(table, index, ref);
      const label = matched(items) + items.length + " " + (child?.type || "targets");
      return `<button type="button" class="selection-link inspection-target-count" data-inspection-targets="${escapeAttr(ref)}"
        data-parent-index="${index}" data-parent-list="${escapeAttr(table.ref)}">${label} ›</button>`;
    }
  };
}

export function mountInspectionWindow(host, table, state, report, { expanded, render, scrollRoot, position } = {}) {
  const { ref, label, rows } = table;
  const count = rows.length;
  const long = count > INLINE_ROWS || table.type || rows.some(row =>
    row.peerTargets?.length > INLINE_TARGETS || row.netTargets?.length > INLINE_TARGETS ||
    row.immediateTargets?.length > INLINE_TARGETS || row.bitDetails?.length > INLINE_BITS);
  const placeholder = table.placeholder || (table.type ? "Filter endpoints…" : "Filter pin, net, target or direction…");
  const textAt = table.textAt || (i => inspectionText(rows[i]));
  const keyAt = table.keyAt || (i => inspectionRowKey(rows[i], i));
  const size = table.pageSize || INSPECTION_ROW_PAGE_SIZE;
  let failed = false;
  function onError({ error, ref: _ref, ...range }) {
    if (failed || host.isConnected === false || error?.name === "AbortError" || error?.code === "CANCELLED") return;
    failed = true;
    try { report?.({ error, group: ref, operation: "netlist.inspector.list",
      code: "netlist.inspector-list-unavailable", ...range, outcome: "selection retained" }); }
    catch { /* Diagnostics cannot hide a retained list. */ }
  }
  const directions = long && ["connections", "pin-signals", "expression-drivers"].includes(ref)
    ? new Set(rows.map(row => row.direction).filter(Boolean)) : null;
  const categories = directions?.size > 1 ? {
    label: "Pin direction", valueAt: i => rows[i].direction,
    values: [...directions].map(dir => [dir, ({ input: "Inputs", output: "Outputs", inout: "Inouts" })[dir] || dir])
  } : null;
  return mountContinuousList(host, {
    ref, label, count, state, pageSize: size, keyAt, scrollRoot, categories,
    restore: !position || position.anchor === ref,
    tag: table.tag || "table", className: table.className, header: table.header,
    textAt: long ? textAt : undefined, placeholder, estimate: table.estimate || 42, numbers: !!long,
    renderRow: i => table.renderRow(i, render && rowContext(table, i, state, expanded, render)),
    onError, onRange({ start, end, total }) {
      failed = false;
      if (!position || position.mounting) return;
      if (start < total && end > start && start > 0) position.anchor = ref;
      else if (position.anchor === ref && start === 0) position.anchor = null;
    }
  });
}

export function bindInspectionWindows(container, tables, report, render) {
  for (const tab of ["connections", "attributes", "analysis"]) {
    const panel = container.querySelector("[data-object-" + tab + "]");
    if (!panel) continue;
    const roots = new Map();
    for (const host of panel.querySelectorAll("[data-pin-list], [data-inspection-list]")) {
      const ref = host.hasAttribute("data-pin-list") ? "pin-signals" : host.dataset.inspectionList;
      const table = tables.get(tab + "/" + ref);
      if (table) roots.set(ref, { table, host });
    }
    if (roots.size) bindPanel(container, panel, tab, roots, report, render);
  }
}

function bindPanel(container, panel, tab, roots, report, render) {
  const scrollRoot = container.closest("#selectionDetails");
  const pins = panel.querySelector("[data-inspector-pin-details]");
  const mapping = panel.querySelector(".connection-adapter-details");
  const mounted = new Map();
  const content = [...panel.children];
  let active, state, detail;
  // Focusing the summary can scroll the browser back to the first pin
  // before the keyboard toggle arrives. Retain the position read before
  // focus entered the summary, only for this disclosure.
  const pinTitle = pins?.querySelector("summary");
  let pinPosition;
  pinTitle?.addEventListener("focus", () => {
    if (pins.open) pinPosition = { ...state.lists["pin-signals"] };
  });
  pinTitle?.addEventListener("blur", () => { pinPosition = null; });
  function unmount(ref) {
    const entry = mounted.get(ref);
    if (!entry) return;
    entry.control?.destroy();
    // A detached detail must not emit a second mutation that would cause
    // the tab controller to replay the previous detail's scroll position.
    if (entry.host.isConnected) entry.host.replaceChildren();
    mounted.delete(ref);
  }
  function mount(table, host, view) {
    const { ref } = table;
    if (mounted.has(ref)) return;
    if (table.compact) {
      host.innerHTML = table.compact();
      mounted.set(ref, { table, host, view });
      return;
    }
    const control = mountInspectionWindow(host, table, view, details => report?.({ ...details, tab }),
      { expanded: state.expanded, render, scrollRoot, position: state });
    mounted.set(ref, { table, control, view, host });
  }
  function viewFor(ref) {
    return state.lists[ref] ??= {};
  }

  function sync() {
    const layer = state.stack.at(-1);
    if (detail && (!active || detail.layer !== layer)) {
      detail.section.remove();
      unmount(detail.layer.ref);
      detail = null;
    }
    if (active) for (const node of content) node.hidden = !!layer;
    for (const [ref, { host, table }] of roots) {
      const visible = active && !layer && !host.closest("details:not([open])");
      if (ref === "pin-signals") {
        host.closest("[data-pin-table-host]").toggleAttribute("data-inspector-signals", visible);
        if (visible) host.dataset.inspectionList = ref;
        else delete host.dataset.inspectionList;
      }
      if (visible) mount(table, host, viewFor(ref));
      else unmount(ref);
    }
    if (!active || !layer || detail) return;
    const section = panel.ownerDocument.createElement("section");
    section.className = "inspection-detail";
    const table = detailTable(layer, render);
    section.innerHTML = `<button type="button" class="mini-button" data-inspection-back>← Back to ${escapeHtml(layer.label)}</button>
      <h3>${escapeHtml(table.label)}</h3><div data-inspection-list="${escapeAttr(table.ref)}"></div>`;
    panel.prepend(section);
    detail = { layer, section };
    mount(table, section.lastElementChild, layer.view);
  }

  function open(child, page) {
    if (!active || !child) return;
    const source = mounted.get(child.parent);
    if (!source) return;
    // A named remote group is addressed by its original child sequence.
    const query = page ? "" : source.view.query;
    const view = { query: query && inspectionMatches(child.rows, query)?.length ? query : "" };
    state.stack.push({ ...child, view });
    state.anchor = null;
    sync();
    const entry = mounted.get(child.ref);
    if (page) entry.control.openPage(page);
    else {
      focusInspectionPage(panel, detail.section);
      detail.section.firstElementChild.focus({ preventScroll: true });
    }
    state.scrollTop = scrollRoot.scrollTop;
  }

  function back() {
    const layer = state.stack.pop();
    if (!layer) return;
    state.anchor = layer.parent;
    sync();
    const entry = mounted.get(layer.parent);
    if (!entry) return;
    entry.control.goTo(layer.index, { focus: false });
    state.scrollTop = scrollRoot.scrollTop;
    const button = [...entry.host.querySelectorAll("[data-inspection-targets], [data-connection-bit-details]")]
      .find(node => node.dataset.inspectionTargets === layer.ref || "connection-bits:" + node.dataset.connectionBitDetails === layer.ref);
    (button?.querySelector("summary") || button)?.focus({ preventScroll: true });
  }

  function bitGroup(index) {
    for (const entry of mounted.values()) {
      if (!["connections", "pin-signals", "expression-drivers"].includes(entry.table.ref)) continue;
      const child = childAt(entry.table, index - (entry.table.offset || 0), "connection-bits:" + index);
      if (child) return child;
    }
  }
  function setExpanded(child, value) {
    const index = Number(child.ref.split(":")[1]);
    const entry = mounted.get(child.parent);
    if (!entry) return;
    const disclosure = entry.host.querySelector('[data-connection-bit-details="' + index + '"]');
    if (value && child.rows.length > INLINE_BITS) {
      if (disclosure) disclosure.open = false;
      open(child);
      return;
    }
    if (value) state.expanded.set(index, inspectionRowKey(entry.table.rows[child.index], index));
    else state.expanded.delete(index);
    if (!disclosure) return;
    disclosure.open = value;
    const list = disclosure.querySelector("[data-inspection-list]");
    if (!value) list.replaceChildren();
    else if (!list.hasChildNodes()) {
      const context = rowContext(entry.table, child.index, entry.view, state.expanded, render);
      const rows = child.rows.map((bit, i) => render.bits(bit, i, context, index)).join("");
      list.innerHTML = `<table class="connection-table connection-bit-mapping-table"><thead><tr><th>Net</th>
        <th>Connected</th></tr></thead><tbody>${rows}</tbody></table>`;
    }
  }

  function children() {
    const groups = [];
    for (const { table, control } of mounted.values()) {
      if (table.tag === "div") continue;
      const children = pageChildren(table, control.page, control.order);
      groups.push(...children);
      for (const child of children) {
        if (child.type === "bits" && state.expanded.has(Number(child.ref.split(":")[1]))) {
          for (const target of pageChildren(child, 1)) groups.push({
            ...target, parent: table.ref, index: child.index, key: child.key + target.key
          });
        }
      }
    }
    return groups;
  }
  registerListProvider(panel, () => children().filter(item => item.type !== "bits").map(item => ({
    ref: item.ref, pages: Math.ceil(item.rows.length / item.pageSize), page: 1, openPage: page => open(item, page)
  })));
  registerDisclosureProvider(panel, () => {
    const list = children().filter(item => item.type === "bits").map(item => ({
      ref: item.ref, open: state.expanded.has(Number(item.ref.split(":")[1])), setOpen: value => setExpanded(item, value)
    }));
    if (detail?.layer.type === "bits") list.push({ ref: detail.layer.ref, open: true, setOpen: value => { if (!value) back(); } });
    return list;
  });

  bindInspectionPages(panel, null, (next, visible) => {
    active = visible;
    state = next;
    state.lists ??= Object.create(null);
    state.expanded ??= new Map();
    state.stack ??= [];
    if (pins) pins.open = state.pinsOpen ?? true;
    if (mapping) mapping.open = state.mappingOpen ?? false;
    // Rebind to this refresh's source. Never replay a child by index alone.
    let parent;
    state.stack = state.stack.flatMap(layer => {
      const table = parent || roots.get(layer.parent)?.table;
      const item = table && childAt(table, layer.index, layer.ref);
      if (item?.key !== layer.key) return [];
      parent = { ...layer, ...item };
      return [parent];
    });
    state.mounting = true;
    try { sync(); }
    finally { state.mounting = false; }
    if (active && state.anchor && mounted.has(state.anchor)) state.scrollTop = scrollRoot.scrollTop;
    for (const [index, key] of state.expanded) {
      if (!active || state.stack.length) break;
      const child = bitGroup(index);
      if (!child || inspectionRowKey(mounted.get(child.parent).table.rows[child.index], index) !== key) state.expanded.delete(index);
    }
  });
  panel.addEventListener("click", event => {
    if (event.target.closest("[data-inspection-back]")) return back();
    if (event.target.closest("[data-inspection-parent]")) {
      const hierarchy = mounted.get("hierarchy");
      if (hierarchy) hierarchy.control.goTo(0);
      return;
    }
    const button = event.target.closest("[data-inspection-targets]");
    if (!button) return;
    const entry = mounted.get(button.dataset.parentList);
    if (entry) open(childAt(entry.table, Number(button.dataset.parentIndex), button.dataset.inspectionTargets));
  });
  panel.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !detail || event.defaultPrevented || event.isComposing || event.target.matches("input,textarea,select")) return;
    event.preventDefault();
    event.stopPropagation();
    back();
  });
  panel.addEventListener("toggle", event => {
    const disclosure = event.target;
    if (!active || !panel.contains(disclosure)) return;
    if (disclosure === mapping) state.mappingOpen = mapping.open;
    if (disclosure === pins) {
      if (!pins.open && pinPosition) state.lists["pin-signals"] = pinPosition;
      pinPosition = null;
      if (pins.open && state.pinsOpen === false && state.lists["pin-signals"]?.index > 0) state.anchor = "pin-signals";
      state.pinsOpen = pins.open;
    }
    if (!disclosure.matches("[data-connection-bit-details]")) return sync();
    const child = bitGroup(Number(disclosure.dataset.connectionBitDetails));
    if (child) setExpanded(child, disclosure.open);
  }, true);
}
