import { escapeHtml, renderDefinitionRows } from "./html.js";

export function groupAttributesByCategory(attributes = [], origins = []) {
  const groups = new Map();
  for (const [index, entry] of (attributes || []).entries()) {
    if (!entry || !entry.key) continue;
    const category = entry.category || "attr";
    if (!groups.has(category)) groups.set(category, []);
    const range = entry.targetRange;
    const suffix = range ? `[${range.left}${range.left === range.right ? "" : ":" + range.right}]` : "";
    const name = origins[index];
    const target = !range && entry.bitTarget ? entry.bitTarget :
      name ? name + (suffix && name.startsWith("\\") ? " " : "") + suffix : entry.bitTarget || suffix;
    const source = [target, entry.line && `line ${entry.line}`].filter(Boolean).join(" · ");
    groups.get(category).push([source ? `${entry.key} · ${source}` : entry.key, entry.value ?? entry.rawValue ?? ""]);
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
    <dl class="stats-list attribute-list">${renderDefinitionRows(rows)}</dl>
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

export function renderObjectAttributesSection(inspection, signalDetails = "") {
  if (!inspection) return "";
  const titleMap = {
    cell: "Instance attributes",
    input: "Port attributes",
    output: "Port attributes",
    port: "Port attributes",
    net: "Net attributes"
  };
  const blocks = [signalDetails];
  const heading = titleMap[inspection.kind] || "Attributes";
  if (inspection.attributeState === "unavailable") blocks.push('<p class="details-empty">Attributes unavailable.</p>');
  else if (!signalDetails || inspection.attributes?.length) blocks.push(`<section class="connection-section attributes-section">
    <h3>${escapeHtml(heading)}</h3>
    ${renderAttributeGroups(inspection.attributes, "No attributes on this object.", inspection.attributeOrigins)}
  </section>`);

  if (inspection.referencedModuleName && inspection.attributeState !== "unavailable") {
    const moduleLabel = inspection.referencedModuleDisplayName || inspection.referencedModuleName;
    blocks.push(`<section class="connection-section attributes-section">
      <h3>Module attributes <span class="connection-scope-label">${escapeHtml(moduleLabel)}</span></h3>
      ${renderAttributeGroups(inspection.moduleAttributes, "No module attributes on referenced module.")}
    </section>`);
  }

  const { overview = [], details = [] } = inspection.definitionPresentation || { overview: inspection.definitionRows };
  if (overview.length || details.length) {
    blocks.push(`<section class="connection-section attributes-section">
      <h3>Definition &amp; inference</h3>
      ${overview.length ? `<dl class="stats-list">${renderDefinitionRows(overview)}</dl>` : ""}
      ${details.length ? `<details data-inspector-inference-details><summary>Inference details</summary>
        <dl class="stats-list">${renderDefinitionRows(details)}</dl>
      </details>` : ""}
    </section>`);
  }

  return `<section data-inspector-section="attributes" data-object-attributes aria-label="Attributes">${blocks.join("")}</section>`;
}
