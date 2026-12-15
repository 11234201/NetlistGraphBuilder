import { escapeHtml, renderDefinitionRows } from "./html.js";
import { bindInspectionPages, clampInspectionPage, focusInspectionPage, getPage,
  INSPECTION_ROW_PAGE_SIZE, INSPECTION_TARGET_PAGE_SIZE } from "./inspection_paging.js";

// Conflicts span the whole declaration. Group only the visible page and
// retain source order and offsets, including identical repeated rows.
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
  function render(pages) {
    multiple ??= conflictingKeys(entries, keyFor);
    const { items, start, pager } = getPage(entries, group, pages);
    const groups = new Map();
    items.forEach((_, offset) => {
      const index = sourceIndex(start + offset, primary), entry = entries[index];
      if (!entry?.key) return;
      const scope = scopeAt(coverage, index), category = entry.category || "attr";
      const id = JSON.stringify([scope?.signalId, category]);
      const label = scope ? (scope.primary ? "Declaration · " : "Folded alias · ") : "";
      if (!groups.has(id)) groups.set(id, { category, label, rows: [] });
      groups.get(id).rows.push(renderRow(entry, index, origins[index] ?? scope?.name, multiple.has(keyFor(entry, index)), scope));
    });
    return [...groups.values()].map(({ category, label, rows }) => `<div class="attributes-group">
      <h4>${label}<code>${escapeHtml(category)}</code></h4>
      <dl class="stats-list attribute-list">${rows.join("")}</dl>
    </div>`).join("") + pager;
  }
  return { kind: "annotations", group, heading, count: entries.length, render };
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
  const lazy = defer && block.count > INSPECTION_ROW_PAGE_SIZE;
  return `<div data-inspection-list="${block.group}"${lazy ? " data-deferred-list" : ""}>${lazy ? "" : block.render(pages)}</div>`;
}

const navigatorState = new WeakMap();

export function mountModuleAttributes(container, { compareActive, currentModule, leftModule, rightModule }, identities = {}) {
  const previous = navigatorState.get(container);
  const pages = {}, blocks = new Map();
  function moduleSection(source, module, label) {
    const entries = module?.attributeState !== "unavailable" && Array.isArray(module?.attributes) ? module.attributes : [];
    const title = label ? label + " · " + (module?.displayName || module?.name || label) : "Module attributes";
    const block = annotations(source, title, entries);
    const { group, count } = block;
    if (identities[source] && previous?.identities[source] === identities[source]) {
      pages[group] = clampInspectionPage(count, previous.pages[group]);
    }
    if (count > INSPECTION_ROW_PAGE_SIZE) blocks.set(source, block);
    const tag = label ? "h4" : "h3";
    const empty = module?.attributeState === "unavailable" ? "Attributes unavailable." : "No module attributes.";
    return `<div data-module-attribute-panel="${source}"${label ? ' class="module-attributes-side"' : ""}>
      <${tag}>${escapeHtml(title)}</${tag}>${count ? attributeList(block, pages) : `<p class="details-empty">${empty}</p>`}</div>`;
  }
  container.innerHTML = compareActive
    ? "<h3>Module attributes</h3>" + moduleSection("left", leftModule, "A") + moduleSection("right", rightModule, "B")
    : currentModule ? moduleSection("single", currentModule) : "";
  navigatorState.set(container, { identities, pages });
  for (const panel of container.querySelectorAll?.("[data-module-attribute-panel]") || []) {
    const block = blocks.get(panel.dataset.moduleAttributePanel);
    if (!block) continue;
    bindInspectionPages(panel, (list, page) => {
      pages[block.group] = page;
      list.innerHTML = block.render(pages);
      focusInspectionPage(panel, list);
    });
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
  return `<section class="connection-section attributes-section">
    <h3>Definition &amp; inference</h3>
    ${overview.length ? `<dl class="stats-list">${renderDefinitionRows(overview)}</dl>` : ""}
    ${details.length ? `<details data-inspector-inference-details><summary>Inference details</summary>
      <dl class="stats-list"${deferLists ? " data-deferred-list" : ""}>${deferLists ? "" : renderDefinitionRows(details)}</dl>
    </details>` : ""}
  </section>`;
}
