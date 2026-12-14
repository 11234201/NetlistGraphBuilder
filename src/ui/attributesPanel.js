import { escapeHtml, renderDefinitionRows } from "./html.js";
import { bindInspectionPages, focusInspectionPage, getPage, renderPager, INSPECTION_ROW_PAGE_SIZE } from "./inspection_paging.js";

// Compute conflicts over a declaration before slicing it into pages. Identical
// repeated rows are retained, including across page and category boundaries.
function attributeKey(entry, name) {
  const range = entry.targetRange;
  return JSON.stringify([entry.category || "attr", name, range?.left, range?.right, range ? null : entry.bitTarget, entry.key]);
}

function multipleValues(entries, origins = []) {
  const first = new Map(), multiple = new Set();
  entries.forEach((entry, index) => {
    if (!entry?.key) return;
    const key = attributeKey(entry, origins[index]), value = entry.value ?? entry.rawValue ?? "";
    if (!first.has(key)) first.set(key, value);
    else if (first.get(key) !== value) multiple.add(key);
  });
  return multiple;
}

export function groupAttributesByCategory(attributes = [], origins = [], start = 0, multiple = multipleValues(attributes, origins)) {
  const groups = new Map();
  for (const [offset, entry] of attributes.entries()) {
    if (!entry?.key) continue;
    const index = start + offset;
    const category = entry.category || "attr";
    if (!groups.has(category)) groups.set(category, []);
    const range = entry.targetRange;
    const suffix = range ? `[${range.left}${range.left === range.right ? "" : ":" + range.right}]` : "";
    const name = origins[index];
    const target = !range && entry.bitTarget ? entry.bitTarget :
      name ? name + (suffix && name.startsWith("\\") ? " " : "") + suffix : entry.bitTarget || suffix;
    const source = [target, entry.line && `line ${entry.line}`].filter(Boolean).join(" · ");
    groups.get(category).push({ index, key: entry.key, source, value: entry.value ?? entry.rawValue ?? "",
      multiple: multiple.has(attributeKey(entry, name)) });
  }
  return groups;
}

function renderRow({ index, key, source, value, multiple }) {
  const origin = source ? ` <span class="attribute-origin">· ${escapeHtml(source)}</span>` : "";
  const badge = multiple ? ' <span class="attribute-multiple">Multiple values</span>' : "";
  return `<dt data-attribute-index="${index}">${escapeHtml(key)}${origin}${badge}</dt><dd>${escapeHtml(value)}</dd>`;
}

export function createAttributePages({ entries, origins, source }) {
  const group = "attributes:" + source;
  const multiple = multipleValues(entries, origins);
  return function render(pages) {
    const { items, start, page } = getPage(entries, group, pages, INSPECTION_ROW_PAGE_SIZE);
    const groups = groupAttributesByCategory(items, origins, start, multiple);
    return [...groups].map(([category, rows]) => `<div class="attributes-group">
      <h4><code>${escapeHtml(category)}</code></h4>
      <dl class="stats-list attribute-list">${rows.map(renderRow).join("")}</dl>
    </div>`).join("") + renderPager(entries.length, group, page, INSPECTION_ROW_PAGE_SIZE);
  };
}

function attributeList(block, pages, defer) {
  const lazy = defer && block.entries.length > INSPECTION_ROW_PAGE_SIZE;
  return `<div data-inspection-list="attributes:${block.source}"${lazy ? " data-deferred-list" : ""}>${
    lazy ? "" : (block.renderPages || createAttributePages(block))(pages)}</div>`;
}

function modulesForSummary(options) {
  function block(source, module, graph, side) {
    const title = module?.displayName || graph?.moduleDisplayName || module?.name || graph?.moduleName || side;
    const entries = module?.attributes ?? graph?.moduleAttributes;
    return { source, heading: side ? side + " · " + title : "Module attributes",
      entries: Array.isArray(entries) ? entries : [], unavailable: module?.attributeState === "unavailable" };
  }
  if (options.compareActive) return [block("left", options.leftModule, options.leftGraph, "A"),
    block("right", options.rightModule, options.rightGraph, "B")];
  return options.currentModule || options.graph ? [block("single", options.currentModule, options.graph)] : [];
}

function moduleMarkup(blocks, pages) {
  const compare = blocks.length > 1, tag = compare ? "h4" : "h3";
  return (compare ? "<h3>Module attributes</h3>" : "") + blocks.map(block => {
    const { source, entries, heading, unavailable } = block;
    const content = entries.length && !unavailable ? attributeList(block, pages, false)
      : `<p class="details-empty">${unavailable ? "Attributes unavailable." : "No module attributes."}</p>`;
    return `<div data-module-attribute-panel="${source}"${compare ? ' class="module-attributes-side"' : ""}>
      <${tag}>${escapeHtml(heading)}</${tag}>${content}</div>`;
  }).join("");
}

export function renderModuleAttributesSummary(options = {}) {
  return moduleMarkup(modulesForSummary(options), {});
}

const navigatorState = new WeakMap();

export function mountModuleAttributes(container, options, identities) {
  const blocks = modulesForSummary(options), previous = navigatorState.get(container);
  const pages = {};
  for (const { source, entries } of blocks) {
    const group = "attributes:" + source;
    if (previous?.identities[source] === identities[source] && identities[source]) {
      pages[group] = getPage(entries, group, previous.pages, INSPECTION_ROW_PAGE_SIZE).page;
    }
  }
  for (const block of blocks) {
    if (block.entries.length > INSPECTION_ROW_PAGE_SIZE) block.renderPages = createAttributePages(block);
  }
  navigatorState.set(container, { identities, pages });
  container.innerHTML = moduleMarkup(blocks, pages);
  for (const panel of container.querySelectorAll?.("[data-module-attribute-panel]") || []) {
    const block = blocks.find(item => item.source === panel.dataset.moduleAttributePanel);
    if (!block || block.entries.length <= INSPECTION_ROW_PAGE_SIZE) continue;
    const list = panel.querySelector("[data-inspection-list]");
    bindInspectionPages(panel, (group, page) => {
      pages[group] = page;
      list.innerHTML = block.renderPages(pages);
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
  const definition = inspection.definitionDisplay ?? inspection.definitionPresentation ?? { overview: inspection.definitionRows };
  if (definition.overview?.length || definition.details?.length) blocks.push({ kind: "definition", definition });
  const heading = Object.hasOwn(attributeHeadings, inspection.kind) && attributeHeadings[inspection.kind];
  const applicable = heading && !inspection.isExpression;
  const state = inspection.attributeState ?? (!applicable ? "inapplicable"
    : !Array.isArray(inspection.attributes) ? "not-queried"
    : inspection.attributes.length || inspection.moduleAttributes?.length ? "available" : "empty");
  if (state === "unavailable") blocks.push({ kind: "notice", text: "Attributes unavailable." });
  else if (state === "not-queried") blocks.push({ kind: "notice", text: "Source attributes were not queried in this view." });
  else if (state === "available") {
    if (inspection.attributes.length) blocks.push({ kind: "annotations", source: "object", heading,
      entries: inspection.attributes, origins: inspection.attributeOrigins });
    if (inspection.referencedModuleName && inspection.moduleAttributes?.length) {
      blocks.push({ kind: "annotations", source: "module", heading: "Module attributes",
        module: inspection.referencedModuleDisplayName || inspection.referencedModuleName, entries: inspection.moduleAttributes });
    }
  }
  if (inspection.pinSignals?.length) blocks.push({ kind: "pins" });
  if (!blocks.length && state === "empty") blocks.push({ kind: "notice", text: "No attributes on this object." });
  return { state, blocks };
}

export function renderAttributeBlock(block, { pages = {}, deferLists } = {}) {
  if (block.kind === "notice") return `<p class="details-empty">${escapeHtml(block.text)}</p>`;
  if (block.kind === "annotations") {
    const source = [block.module, block.entries.length].filter(Boolean).join(" · ");
    return `<section class="connection-section attributes-section">
      <h3>${escapeHtml(block.heading)} <span class="connection-scope-label">${escapeHtml(source)}</span></h3>
      ${attributeList(block, pages, deferLists)}
    </section>`;
  }
  const { overview = [], details = [] } = block.definition;
  return `<section class="connection-section attributes-section">
    <h3>Definition &amp; inference</h3>
    ${overview.length ? `<dl class="stats-list">${renderDefinitionRows(overview)}</dl>` : ""}
    ${details.length ? `<details data-inspector-inference-details><summary>Inference details</summary>
      <dl class="stats-list"${deferLists ? " data-deferred-list" : ""}>${deferLists ? "" : renderDefinitionRows(details)}</dl>
    </details>` : ""}
  </section>`;
}
