import { escapeHtml, renderDefinitionRows } from "./html.js";

export function groupAttributesByCategory(attributes = [], origins = []) {
  const groups = new Map();
  const values = new Map();
  for (const [index, entry] of (attributes || []).entries()) {
    if (!entry || !entry.key) continue;
    const category = entry.category || "attr";
    if (!groups.has(category)) groups.set(category, []);
    const range = entry.targetRange;
    const suffix = range ? `[${range.left}${range.left === range.right ? "" : ":" + range.right}]` : "";
    const name = origins[index];
    const target = !range && entry.bitTarget ? entry.bitTarget :
      name ? name + (suffix && name.startsWith("\\") ? " " : "") + suffix : entry.bitTarget || suffix;
    const key = JSON.stringify([category, name, range?.left, range?.right, entry.bitTarget, entry.key]);
    const value = entry.value ?? entry.rawValue ?? "";
    if (!values.has(key)) values.set(key, new Set());
    values.get(key).add(value);
    const source = [target, entry.line && `line ${entry.line}`].filter(Boolean).join(" · ");
    groups.get(category).push({ index, key: entry.key, source, value, values: values.get(key) });
  }
  return groups;
}

export function renderAttributeGroups(attributes, emptyText = "No attributes.", origins) {
  const groups = groupAttributesByCategory(attributes, origins);
  if (groups.size === 0) {
    return `<p class="details-empty">${escapeHtml(emptyText)}</p>`;
  }
  return [...groups.entries()].map(([category, rows]) => `<div class="attributes-group">
    <h4><code>${escapeHtml(category)}</code></h4>
    <dl class="stats-list attribute-list">${rows.map(({ index, key, source, value, values }) =>
      `<dt data-attribute-index="${index}">${escapeHtml(key)}${source ? ` <span class="attribute-origin">· ${escapeHtml(source)}</span>` : ""}${values.size > 1 ? ' <span class="attribute-multiple">Multiple values</span>' : ""}</dt><dd>${escapeHtml(value)}</dd>`).join("")}</dl>
  </div>`).join("");
}

export function renderModuleAttributesSummary({
  compareActive = false,
  currentModule = null,
  graph = null,
  leftModule = null,
  rightModule = null,
  leftGraph = null,
  rightGraph = null
} = {}) {
  if (compareActive) {
    const sides = [
      { label: "A", module: leftModule, graph: leftGraph },
      { label: "B", module: rightModule, graph: rightGraph }
    ];
    const blocks = sides.map(({ label, module, graph: sideGraph }) => {
      const title = module?.displayName || sideGraph?.moduleDisplayName || module?.name || sideGraph?.moduleName || label;
      const attrs = module?.attributes || sideGraph?.moduleAttributes || [];
      return `<div class="module-attributes-side">
        <h4>${escapeHtml(label)} · ${escapeHtml(title)}</h4>
        ${renderAttributeGroups(attrs, module?.attributeState === "unavailable" ? "Attributes unavailable." : "No module attributes.")}
      </div>`;
    }).join("");
    return `<h3>Module attributes</h3>${blocks}`;
  }
  if (!currentModule && !graph) return "";
  const attrs = currentModule?.attributes || graph?.moduleAttributes || [];
  return `<h3>Module attributes</h3>${renderAttributeGroups(attrs,
    currentModule?.attributeState === "unavailable" ? "Attributes unavailable." : "No module attributes.")}`;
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

export function renderAttributeBlock(block) {
  if (block.kind === "notice") return `<p class="details-empty">${escapeHtml(block.text)}</p>`;
  if (block.kind === "annotations") {
    const source = [block.module, block.entries.length].filter(Boolean).join(" · ");
    return `<section class="connection-section attributes-section">
      <h3>${escapeHtml(block.heading)} <span class="connection-scope-label">${escapeHtml(source)}</span></h3>
      ${renderAttributeGroups(block.entries, undefined, block.origins)}
    </section>`;
  }
  const { overview = [], details = [] } = block.definition;
  return `<section class="connection-section attributes-section">
    <h3>Definition &amp; inference</h3>
    ${overview.length ? `<dl class="stats-list">${renderDefinitionRows(overview)}</dl>` : ""}
    ${details.length ? `<details data-inspector-inference-details><summary>Inference details</summary>
      <dl class="stats-list">${renderDefinitionRows(details)}</dl>
    </details>` : ""}
  </section>`;
}
