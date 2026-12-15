import { mountInspectionWindow } from "./inspection_windows.js";
import { escapeHtml, renderDefinitionRows } from "./html.js";
import { getPage, bindInspectionPages, clampInspectionPage,
  INSPECTION_ROW_PAGE_SIZE, INSPECTION_TARGET_PAGE_SIZE } from "./inspection_paging.js";

// Conflicts span the whole declaration. The grouping boundaries belong to
// the source sequence, never the moving viewport or the current filter.
function conflictingKeys(entries, keyFor) {
  const first = new Map(), multiple = new Set();
  entries.forEach((entry, index) => {
    if (!entry?.key) return;
    const id = keyFor(entry, index), value = entry.value ?? entry.rawValue ?? "";
    if (!first.has(id)) first.set(id, value);
    else if (first.get(id) !== value) multiple.add(id);
  });
  return multiple;
}

// The query stores each declaration once, in source-index order. Move the
// primary run first for display without reordering or copying source rows.
function sourceIndex(index, primary) {
  if (!primary || index >= primary.start + primary.count) return index;
  return index < primary.count ? primary.start + index : index - primary.count;
}

function firstIndex(items, predicate) {
  let low = 0, high = items.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (predicate(items[mid])) high = mid;
    else low = mid + 1;
  }
  return low;
}

function scopeAt(coverage, index) {
  const scope = coverage[firstIndex(coverage, run => run.start > index) - 1];
  return scope && index < scope.start + scope.count ? scope : undefined;
}

function annotations(source, heading, entries, origins = [], coverage = []) {
  const group = "attributes:" + source;
  const primary = coverage.find(scope => scope.primary);
  let multiple;
  function keyFor({ key, category, targetRange: range, bitTarget }, index) {
    const id = scopeAt(coverage, index)?.signalId ?? origins[index];
    return JSON.stringify([category || "attr", id, range?.left, range?.right, range ? null : bitTarget, key]);
  }
  // Preserve the original category runs in each compatibility block. A
  // window can cross several blocks and must not regroup the visible rows.
  const runs = new Map();
  function at(position) {
    const start = position - position % INSPECTION_ROW_PAGE_SIZE;
    if (!runs.has(start)) {
      const groups = new Map();
      for (let i = start; i < Math.min(entries.length, start + INSPECTION_ROW_PAGE_SIZE); i++) {
        const index = sourceIndex(i, primary), entry = entries[index];
        const scope = scopeAt(coverage, index), category = entry?.category || "attr";
        const id = JSON.stringify([scope?.signalId, category]);
        if (!groups.has(id)) groups.set(id, []);
        const label = scope ? (scope.primary ? "Declaration · " : "Folded alias · ") : "";
        const groupRows = groups.get(id);
        groupRows.push({ index, scope, category, label, first: !groupRows.length });
      }
      runs.set(start, [...groups.values()].flat());
    }
    return runs.get(start)[position - start];
  }
  function body({ index, scope }) {
    const entry = entries[index];
    if (!entry?.key) return "";
    multiple ??= conflictingKeys(entries, keyFor);
    return renderRow(entry, index, origins[index] ?? scope?.name, multiple.has(keyFor(entry, index)), scope);
  }
  const title = ({ label, category }) => `<h4>${label}<code>${escapeHtml(category)}</code></h4>`;
  function render(pages) {
    const { items, start, pager } = getPage(entries, group, pages);
    const groups = [];
    items.forEach((_, offset) => {
      const item = at(start + offset);
      if (item.first) groups.push({ title: title(item), rows: [] });
      groups.at(-1).rows.push(body(item));
    });
    return groups.map(item => `<div class="attributes-group">${item.title}
      <dl class="stats-list attribute-list">${item.rows.join("")}</dl>
    </div>`).join("") + pager;
  }
  const table = {
    ref: group, label: heading, rows: entries, tag: "div", className: "inspection-annotations",
    placeholder: "Filter keys, text or origin…", estimate: 57,
    keyAt(position) {
      const { index } = at(position);
      return JSON.stringify([index, keyFor(entries[index], index)]);
    },
    textAt(position) {
      const { index, scope, category } = at(position);
      const entry = entries[index];
      return [category, entry.key, entry.value ?? entry.rawValue, origins[index] ?? scope?.name,
        entry.bitTarget, entry.line].join(" ");
    },
    renderRow(position) {
      const item = at(position);
      return `<div class="attributes-group" aria-label="${escapeHtml(item.label + item.category)}">
        ${item.first ? title(item) : ""}<dl class="stats-list attribute-list">${body(item)}</dl></div>`;
    }
  };
  return { kind: "annotations", group, heading, count: entries.length, render, table };
}

const suffixFor = (left, right) => `[${left}${left === right ? "" : ":" + right}]`;
const namedRange = (name, suffix) => name + (suffix && name.startsWith("\\") ? " " : "") + suffix;

// Coverage consists of disjoint spans in declaration order. Locate the first
// visible span in target order and format just a bounded prefix per row.
function selectedTarget(entry, name, scope) {
  const target = entry.targetRange, spans = scope?.ranges;
  if (!name || scope?.scalar || !spans?.length || (!target && entry.bitTarget)) return "";
  const descending = spans[0].left > spans.at(-1).right;
  const reversed = target ? target.left > target.right : descending;
  const low = target ? Math.min(target.left, target.right) : -Infinity;
  const high = target ? Math.max(target.left, target.right) : Infinity;
  const start = target ? firstIndex(spans, ({ left, right }) => descending
    ? Math.min(left, right) <= high : Math.max(left, right) >= low) : 0;
  const end = target ? firstIndex(spans, ({ left, right }) => descending
    ? Math.max(left, right) < low : Math.min(left, right) > high) : spans.length;
  const labels = [];
  for (let i = 0; i < Math.min(end - start, INSPECTION_TARGET_PAGE_SIZE); i++) {
    const { left, right } = spans[descending === reversed ? start + i : end - 1 - i];
    const a = Math.max(low, Math.min(left, right)), b = Math.min(high, Math.max(left, right));
    if (target && a === low && b === high) return "";
    labels.push(reversed ? suffixFor(b, a) : suffixFor(a, b));
  }
  const hidden = end - start - labels.length;
  if (hidden) labels.push(`+${hidden} more ${hidden === 1 ? "range" : "ranges"}`);
  return labels.length ? "Selected " + namedRange(name, labels.join(", ")) : "";
}

function renderRow(entry, index, name, multiple, scope) {
  const range = entry.targetRange;
  const suffix = range ? suffixFor(range.left, range.right) : "";
  const target = !range && entry.bitTarget ? entry.bitTarget :
    name ? namedRange(name, suffix) : entry.bitTarget || suffix;
  const source = [target, entry.line && `line ${entry.line}`, selectedTarget(entry, name, scope)].filter(Boolean).join(" · ");
  const origin = source ? ` <span class="attribute-origin">· ${escapeHtml(source)}</span>` : "";
  const badge = multiple ? ' <span class="attribute-multiple">Multiple values</span>' : "";
  return `<dt data-attribute-index="${index}">${escapeHtml(entry.key)}${origin}${badge}</dt><dd>${escapeHtml(entry.value ?? entry.rawValue)}</dd>`;
}

function attributeList(block, pages = {}, defer = false) {
  if (pages?.tables) {
    pages.tables.set(pages.tab + "/" + block.group, block.table);
    return `<div data-inspection-list="${block.group}"></div>`;
  }
  const lazy = defer && block.count > INSPECTION_ROW_PAGE_SIZE;
  return `<div data-inspection-list="${block.group}"${lazy ? " data-deferred-list" : ""}>${lazy ? "" : block.render(pages)}</div>`;
}

const navigatorState = new WeakMap();

export function mountModuleAttributes(container, { compareActive, currentModule, leftModule, rightModule }, identities = {}, onFailure) {
  const previous = navigatorState.get(container);
  const states = {}, blocks = new Map();
  const pages = {};
  for (const control of previous?.controls || []) control.destroy();
  function moduleSection(source, module, label) {
    const entries = module?.attributeState !== "unavailable" && Array.isArray(module?.attributes) ? module.attributes : [];
    const title = label ? label + " · " + (module?.displayName || module?.name || label) : "Module attributes";
    const block = annotations(source, title, entries);
    const { group, count } = block;
    if (identities[source] && previous?.identities[source] === identities[source]) {
      states[group] = previous.states[group];
      if (!container.ownerDocument) pages[group] = clampInspectionPage(count, previous.pages[group]);
    }
    if (count) blocks.set(source, block);
    const tag = label ? "h4" : "h3";
    const empty = module?.attributeState === "unavailable" ? "Attributes unavailable." : "No module attributes.";
    return `<div data-module-attribute-panel="${source}"${label ? ' class="module-attributes-side"' : ""}>
      <${tag}>${escapeHtml(title)}</${tag}>${count ? (container.ownerDocument ? `<div data-inspection-list="${group}"></div>` : attributeList(block, pages)) : `<p class="details-empty">${empty}</p>`}</div>`;
  }
  container.innerHTML = compareActive
    ? "<h3>Module attributes</h3>" + moduleSection("left", leftModule, "A") + moduleSection("right", rightModule, "B")
    : currentModule ? moduleSection("single", currentModule) : "";
  const controls = [];
  navigatorState.set(container, { identities, states, controls, pages });
  for (const panel of container.querySelectorAll?.("[data-module-attribute-panel]") || []) {
    const block = blocks.get(panel.dataset.moduleAttributePanel);
    if (!block) continue;
    if (!container.ownerDocument) {
      bindInspectionPages(panel, (list, page) => {
        pages[block.group] = page;
        list.innerHTML = block.render(pages);
      });
      continue;
    }
    const source = panel.dataset.moduleAttributePanel;
    const host = panel.querySelector("[data-inspection-list]");
    controls.push(mountInspectionWindow(host, block.table, states[block.group] ??= {},
      failure => onFailure?.(source, { ...failure, tab: "design" })));
  }
}

const attributeHeadings = {
  cell: "Instance attributes", input: "Port attributes", output: "Port attributes", port: "Port attributes", net: "Net attributes"
};

// Decide order and empty states from facts. In particular, a projected
// selection has no negative evidence about the source's annotations.
export function describeAttributeContent(inspection) {
  const blocks = [];
  if (inspection.signal) blocks.push({ kind: "signal" });
  const { overview = inspection.definitionRows, details } = inspection.definitionPresentation ?? {};
  const additional = inspection.definitionAdditional ?? details;
  if (overview?.length || additional?.length) blocks.push({ kind: "definition", overview, details: additional });
  const heading = inspection.kind === "wiring" && (inspection.attributes || inspection.attributeState) ? attributeHeadings.net
    : Object.hasOwn(attributeHeadings, inspection.kind) && attributeHeadings[inspection.kind];
  const applicable = heading && !inspection.isExpression;
  const state = inspection.attributeState ?? (!applicable ? "inapplicable"
    : !Array.isArray(inspection.attributes) ? "not-queried"
    : inspection.attributes.length || inspection.moduleAttributes?.length ? "available" : "empty");
  if (state === "unavailable") blocks.push({ kind: "notice", text: "Attributes unavailable." });
  else if (state === "not-queried") blocks.push({ kind: "notice", text: "Source attributes were not queried in this view." });
  else if (state === "available" || state === "partial") {
    if (state === "partial") blocks.push({ kind: "notice", text: "Some attributes are unavailable. See Log for details." });
    if (inspection.attributes?.length) blocks.push(annotations("object", heading, inspection.attributes,
      inspection.attributeOrigins ?? [], inspection.attributeCoverage ?? []));
    if (inspection.referencedModuleName && inspection.moduleAttributes?.length) {
      const name = inspection.referencedModuleDisplayName || inspection.referencedModuleName;
      blocks.push({ ...annotations("module", "Module attributes", inspection.moduleAttributes), module: name });
    }
  }
  if (inspection.pinSignals?.length) blocks.push({ kind: "pins" });
  if (!blocks.length && state === "empty") blocks.push({ kind: "notice", text: "No attributes on this object." });
  return { state, blocks };
}

export function renderAttributeBlock(block, { pages = {}, deferLists } = {}) {
  if (block.kind === "notice") return `<p class="details-empty">${escapeHtml(block.text)}</p>`;
  if (block.kind === "annotations") {
    const source = [block.module, block.count].filter(Boolean).join(" · ");
    return `<section class="connection-section attributes-section">
      <h3>${escapeHtml(block.heading)} <span class="connection-scope-label">${escapeHtml(source)}</span></h3>
      ${attributeList(block, pages, deferLists)}
    </section>`;
  }
  const { overview = [], details = [] } = block;
  let additional;
  if (pages?.tables && details.length) {
    pages.tables.set(pages.tab + "/inference", {
      ref: "inference", label: "Inference details", rows: details, tag: "div",
      compact: details.length <= INSPECTION_ROW_PAGE_SIZE
        ? () => `<dl class="stats-list">${renderDefinitionRows(details)}</dl>` : null,
      placeholder: "Filter inference details…", className: "inspection-inference",
      textAt: i => details[i].join(" "), keyAt: i => JSON.stringify([i, details[i][0]]),
      renderRow: i => `<div><dl class="stats-list">${renderDefinitionRows([details[i]])}</dl></div>`
    });
    additional = '<div data-inspection-list="inference"></div>';
  }
  return `<section class="connection-section attributes-section">
    <h3>Definition &amp; inference</h3>
    ${overview.length ? `<dl class="stats-list">${renderDefinitionRows(overview)}</dl>` : ""}
    ${details.length ? `<details data-inspector-inference-details><summary>Inference details</summary>
      ${additional ?? `<dl class="stats-list"${deferLists ? " data-deferred-list" : ""}>${deferLists ? "" : renderDefinitionRows(details)}</dl>`}
    </details>` : ""}
  </section>`;
}
