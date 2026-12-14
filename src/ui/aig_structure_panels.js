import { escapeAttr as attr, escapeHtml as html, renderDefinitionRows } from "./html.js";
import { aigObjectLabel } from "./aig_object_label.js";
import { analysisRange, analysisPageOf, analysisStatusText } from "./analysis_display.js";

const PAGE_SIZE = 100;
const RELATED_SIZE = 20;
const names = { xor: "XOR2", xnor: "XNOR2", mux: "MUX2" };
const reasonNames = { "work-limit": "work budget", "cut-limit": "cuts per node", "cut-cache-limit": "cut cache",
  "result-limit": "result count", "reach-node-limit": "downstream search size", "witness-limit": "stored paths", "detail-node-limit": "path union size", "block-node-limit": "block size" };
function label(workspace, id) {
  const object = workspace.query.nodeById.get(id);
  return object ? aigObjectLabel(object) : id;
}
const node = (workspace, id, text = label(workspace, id)) => `<button type="button" class="selection-link" data-aig-select="${attr(id)}">${html(text)}</button>`;
function formulaName(workspace, id) {
  const signal = workspace.query.nodeById.get(id);
  const name = (signal?.kind === "pi" && signal.primaryNameMapping?.name) || signal?.label || id;
  if (signal?.kind !== "pi" && /^\d+$/.test(name)) return name;
  return /^[\p{L}_$][\p{L}\p{N}_$./\[\]-]*$/u.test(name) ? name : JSON.stringify(name);
}
const action = (id, text) => `<button type="button" class="mini-button" data-aig-analysis-action="${id}">${text}</button>`;
const heading = (workspace, result) => result.category === "block" ? `${names[result.kind]} · ${label(workspace, result.rootId)}`
  : `${label(workspace, result.stemId)} → ${label(workspace, result.mergeId)}`;

// Only the two category tabs share the archived primary page field.
export function aigResultList(panel, category, type, page) {
  const changed = category !== panel.category;
  return { category, type: category === "block" ? type ?? panel.type : panel.type,
    page: page ?? (changed ? panel.otherPage : panel.page) ?? 0,
    otherPage: (changed ? panel.page : panel.otherPage) ?? 0 };
}

export function revealAigStructureSelection(query, panel, id) {
  const result = query?.get(id);
  if (!result) return panel;
  let type = panel.type, page = analysisPageOf(query.list(result.category, type), id, PAGE_SIZE);
  if (page < 0) {
    type = "all";
    page = analysisPageOf(query.list(result.category, type), id, PAGE_SIZE);
  }
  const reset = panel.selectedId === id ? {} : { detailPage: 0, detailSection: null, detailPages: {}, resultRelatedPages: {} };
  return { ...panel, ...reset, selectedId: id, ...aigResultList(panel, result.category, type, Math.max(0, page)) };
}

export function aigDetailSection(result, section, detail) {
  if (result.category === "block") return ["root-uses", "taps"].includes(section) ? section : "uses";
  if (section === "union" && detail?.id === result.id) return section;
  return ["path-a", "path-b"].includes(section) ? section : "witness";
}
function sectionChoices(entries, current) {
  return `<div class="aig-analysis-actions">${entries.map(([key, text]) =>
    `<button type="button" class="mini-button${key === current ? " is-active" : ""}" data-aig-analysis-section="${key}" aria-pressed="${key === current}">${text}</button>`).join("")}</div>`;
}
function detailRange(count, section, view) {
  const requested = view.detailPages?.[section] ?? (!view.detailSection || view.detailSection === section ? view.detailPage : 0);
  return analysisRange(count, requested, PAGE_SIZE);
}
function pager({ page, pages }, target, name) {
  if (pages <= 1) return "";
  const field = target === "results" ? "page" : target === "details" ? "detail-page" : "related-page";
  const button = (text, next) => `<button type="button" data-aig-page-target="analysis-${target}" data-aig-analysis-${field}="${next}"${next < 0 || next >= pages ? " disabled" : ""}>${text}</button>`;
  return `<nav class="inspection-pager" aria-label="${name} pages" data-current-page="${page + 1}" data-page-count="${pages}">${button("Previous", page - 1)}
    <span>${page + 1} / ${pages}</span>${button("Next", page + 1)}</nav>`;
}
function limits(data, subject = "Path union") {
  if (!data?.reasons?.length) return "";
  const causes = data.reasons.map(key => reasonNames[key] || key).join(", ");
  return `<p class="details-empty">${subject} limited by ${html(causes)}.</p>`;
}
function resultLink(workspace, result, selectedId) {
  return `<button type="button" class="aig-analysis-result${result.id === selectedId ? " is-current" : ""}" data-aig-analysis-select="${attr(result.id)}"${result.id === selectedId ? ' aria-current="true"' : ""}>
    <strong>${html(heading(workspace, result))}</strong><small>${result.category === "block"
      ? `${result.nodeIds.length} AND nodes`
      : `Path A: ${result.paths[0].edgeIds.length} edges · Path B: ${result.paths[1].edgeIds.length} edges`}</small></button>`;
}

function scopeSummary(workspace) {
  const mode = workspace.searchFirst ? "Search-first"
    : workspace.analysisScopeLabel?.startsWith("focused") ? "Focused" : "Whole";
  const count = workspace.analysisModel?.nodes.length;
  const parts = [workspace.document.name, mode, workspace.path && "Show Path", count && `${count} visible nodes`];
  return `<p class="recon-scope">${html(parts.filter(Boolean).join(" · "))}</p>`;
}

export function renderAigStructureNavigator(workspace, view = {}) {
  const scope = scopeSummary(workspace);
  if (workspace.searchFirst) {
    return `${scope}<p role="status" data-aig-analysis-status="unavailable">No visible logic to analyze. Open Whole, a Focused neighborhood or Show Path.</p>`;
  }
  const category = view.category === "block" ? "block" : "reconvergence";
  const status = view.status || view.data?.status || "idle";
  const settled = status === "complete" || status === "partial";
  const block = settled && view.data?.blocks, recon = settled && view.data?.reconvergence;
  const data = category === "block" ? block : recon;
  const results = settled ? view.query?.list(category, view.type) || [] : [];
  const range = analysisRange(results.length, view.page, PAGE_SIZE);
  const visible = results.slice(range.start, range.end);
  const hidden = settled && view.selectedId && view.query?.get(view.selectedId) && !visible.some(result => result.id === view.selectedId);
  const filtered = category === "block" && Object.hasOwn(names, view.type);
  const count = part => part ? `${part.results.length}${part.status === "partial" ? " found" : ""}` : "—";
  const roots = view.query?.uniqueRoots;
  const empty = filtered ? `No matching ${names[view.type]} candidates in these results.`
    : data?.status === "partial" ? "None found in the analyzed portion." : "No results in the current analysis.";
  return `${scope}<div class="aig-analysis-status" data-aig-analysis-status="${attr(status)}"><strong role="status">${html(analysisStatusText(status))}</strong>
    ${status === "running" ? action("cancel", "Cancel") : action("run", status === "idle" ? "Analyze" : "Analyze again")}</div>
    ${view.error ? `<p class="details-empty">${html(view.error)}</p>` : ""}
    <div class="aig-panel-tabs" role="tablist" aria-label="Structure analysis">${[["reconvergence", `Reconvergence (${count(recon)})`], ["block", `Blocks (${count(block)})`]].map(([id, text]) =>
      `<button type="button" role="tab" data-aig-analysis-category="${id}" aria-selected="${category === id}"${category === id ? ' class="is-active"' : ""}>${text}</button>`).join("")}</div>
    <p class="details-empty">${category === "block" ? "Blocks are named at the positive root. Select a block to see what each outgoing edge carries." : "Structural paths; input activation is not evaluated."}</p>
    ${category === "block" && block ? `<label class="aig-analysis-filter">Root type <select data-aig-filter="structureType">${[["all", "All types"], ...Object.entries(names)].map(([id, text]) => `<option value="${id}"${view.type === id ? " selected" : ""}>${text}</option>`).join("")}</select></label>
      <p>${filtered ? `${results.length} of ${block.results.length} candidates · ` : ""}${roots ?? "—"} distinct ${roots === 1 ? "root" : "roots"} overall</p>
      ${filtered ? action("clear-filter", "Clear filter") : ""}` : ""}
    ${limits(block, "Blocks")}${limits(recon, "Reconvergence")}
    ${hidden ? action("reveal", "Show current result") : ""}
    <ul class="aig-analysis-list">${visible.map((result) => `<li>${resultLink(workspace, result, view.selectedId)}</li>`).join("")}</ul>
    ${!results.length && settled ? `<p class="details-empty">${empty}</p>` : ""}${pager(range, "results", "Analysis results")}`;
}

export function renderAigStructureInspector(workspace, view, objectId) {
  const selected = view?.query?.get(view.selectedId);
  if (!selected) return null;
  const previous = objectId && workspace.query.getObject(objectId);
  const back = previous ? `Back to ${html(previous.label || previous.id)}` : "Clear highlight";
  return `<section class="aig-structure-details" data-aig-analysis-inspected="${attr(selected.id)}">
    <header class="inspector-object-header">${scopeSummary(workspace)}<h3>${html(heading(workspace, selected))}</h3><div class="aig-analysis-actions">${action("locate", "Locate")}${action("clear", back)}</div></header>
    ${selected.category === "block" ? blockDetails(workspace, selected, view) : reconDetails(workspace, selected, view)}</section>`;
}
function blockDetails(workspace, result, view) {
  const signalIds = new Set([result.rootId, ...result.inputIds]);
  const formulaNames = new Set([...signalIds].map((id) => formulaName(workspace, id)));
  const ambiguous = formulaNames.size < signalIds.size;
  const signalLabel = (id) => ambiguous ? id : formulaName(workspace, id);
  const pinLabel = (id) => ambiguous ? id + " · " + formulaName(workspace, id) : signalLabel(id);
  const root = signalLabel(result.rootId);
  const positive = view.query.functionAtUse(result), negative = view.query.functionAtUse(result, true);
  const formula = view.query.formula(positive, signalLabel);
  return `<h4>Function at the positive root</h4><p class="aig-analysis-formula">${html(root)} = ${html(formula)}</p>
    <dl class="stats-list">${renderDefinitionRows([["Root type", names[positive.kind]],
      ["AND members", result.nodeIds.length], ["Boundary signals", result.boundaryIds.length], ["Effective inputs", result.inputIds.length]])}</dl>
    <h4>Input mapping at the positive root</h4><ul class="aig-pin-list">${Object.entries(positive.pins).map(([role, pin]) => `<li><code>${html(role.toUpperCase())}</code> ${pin.inverted ? "¬" : ""}${node(workspace, pin.nodeId, pinLabel(pin.nodeId))} <small>${pin.inverted ? "inverted" : "positive"}</small></li>`).join("")}</ul>
    ${result.kind === "mux" ? '<p class="details-empty">D0 and D1 show the values selected at the root. An inverted outgoing edge complements both data values and preserves S.</p>' : ""}
    ${renderBlockUses(workspace, view.query.blockUses(result, (workspace.displayAnalysis || workspace.document.analysis).outgoing, workspace.visibleEdgeIds), view, aigDetailSection(result, view.detailSection), {
      positive: `${names[positive.kind]} · ${html(formula)}`,
      inverted: `${names[negative.kind]} · ${html(view.query.formula(negative, signalLabel))}`
    })}
    ${related(workspace, view, result, "reconvergence")}
    ${related(workspace, view, result, "block")}`;
}
function renderBlockUses(workspace, { rootEdges, taps }, view, section, formulas) {
  const choices = (rootEdges.length && taps.length) || section !== "uses"
    ? sectionChoices([["uses", "All uses"], ["root-uses", `Root (${rootEdges.length})`], ["taps", `Internal (${taps.length})`]], section) : "";
  const roots = section === "taps" ? [] : rootEdges, internal = section === "root-uses" ? [] : taps;
  const range = detailRange(roots.length + internal.length, section, view);
  const { start, end } = range;
  const shown = new Set();
  const rows = (ids, rootUse) => ids.map((id) => {
    const edge = workspace.query.edgeById.get(id), phase = edge.inverted ? "inverted" : "positive";
    const port = workspace.query.nodeById.get(edge.target).kind === "po" ? "output port" : `input ${edge.slot}`;
    const source = rootUse ? "" : `${node(workspace, edge.source)} → `;
    const formula = rootUse && !shown.has(phase) ? `<br><code>${formulas[phase]}</code>` : "";
    if (rootUse) shown.add(phase);
    return `<li>${source}${node(workspace, edge.target)} · ${port} · ${phase} edge${formula}</li>`;
  }).join("");
  const rootRows = rows(roots.slice(start, end), true);
  const tapRows = rows(internal.slice(Math.max(0, start - roots.length), Math.max(0, end - roots.length)), false);
  return `${choices}
    ${section !== "taps" && (rootRows || !roots.length) ? `<h4>Root output uses (${roots.length})</h4><ul class="aig-source-list">${rootRows}</ul>` : ""}
    ${tapRows || section === "taps" ? `<h4>External uses of internal signals (${internal.length})</h4><ul class="aig-source-list">${tapRows}</ul>` : ""}
    ${pager(range, "details", "Block uses")}`;
}
function reconDetails(workspace, result, view) {
  const detail = view.detail?.id === result.id ? view.detail : null;
  const section = aigDetailSection(result, view.detailSection, detail);
  const choices = [["witness", "Both paths"], ["path-a", "Path A"], ["path-b", "Path B"]];
  if (detail) choices.push(["union", "Union"]);
  const title = section === "union" ? "Path union nodes" : "Witness paths";
  const [a, b] = result.paths;
  const first = section === "path-b" ? 0 : a.nodeIds.length;
  const count = section === "union" ? detail.nodeIds.length : first + (section === "path-a" ? 0 : b.nodeIds.length);
  const range = detailRange(count, section, view);
  const rows = [];
  for (let index = range.start; index < range.end; index++) {
    if (section === "union") {
      rows.push(`<li>${node(workspace, detail.nodeIds[index])}</li>`);
      continue;
    }
    const branch = index < first ? "A" : "B", path = index < first ? a : b;
    const step = index < first ? index : index - first;
    const edge = step ? workspace.query.edgeById.get(path.edgeIds[step - 1]) : null;
    rows.push(`<li><span class="aig-path-${branch.toLowerCase()}">${branch} · ${step}</span> ${step ? edge?.inverted ? "⇢ ¬" : "→" : ""}${node(workspace, path.nodeIds[step])}</li>`);
  }
  const retry = view.detailStatus === "error" || view.detailStatus === "cancelled";
  return `<dl class="stats-list">${renderDefinitionRows([["Stem", label(workspace, result.stemId)], ["Merge", label(workspace, result.mergeId)],
    ["Path A / B AND depth", result.paths.map((path) => path.andDepth).join(" / ")], ["Path union", detail ? `${detail.nodeIds.length} nodes · ${detail.edgeIds.length} edges (${detail.status})` : view.detailStatus === "running" ? "Computing…" : "Witness paths only"]])}</dl>
    <p class="aig-analysis-legend"><span class="aig-path-a">● Path A</span> <span class="aig-path-b">● Path B</span> · dashed = inverted</p>
    <p class="details-empty">The two paths share only their stem and merge. Other paths in the union are teal; nested pairs remain separate results.</p>
    ${limits(detail)}${view.detailError ? `<p class="details-empty">${html(view.detailError)}</p>` : ""}
    ${view.detailStatus === "cancelled" ? '<p class="details-empty">Path union cancelled.</p>' : ""}
    ${retry ? action("retry-detail", "Retry detail") : ""}
    ${sectionChoices(choices, section)}
    <h4>${title}</h4><ol class="aig-witness-list">${rows.join("")}</ol>${pager(range, "details", title)}
    ${related(workspace, view, result, "block", detail)}`;
}
function related(workspace, view, subject, category, detail) {
  const results = view.query?.relatedTo(subject, category, detail) || [];
  if (!results.length) return "";
  const title = category === "block" ? "Related blocks" : "Related reconvergence";
  const pages = subject.category ? view.resultRelatedPages : view.objectRelatedPages;
  const basis = subject.category === "reconvergence" ? (detail ? "On the path union" : "On the two witness paths")
    : subject.category === "block" ? (category === "block" ? "Same root" : "Witness paths through members or boundary signals") : "";
  const range = analysisRange(results.length, pages?.[category], RELATED_SIZE);
  return `<h4>${title} (${results.length}${view.status === "partial" ? " found" : ""})</h4>
    ${basis ? `<small>${basis}</small>` : ""}
    <ul class="aig-analysis-list">${results.slice(range.start, range.end).map((result) => `<li>${resultLink(workspace, result, view.selectedId)}</li>`).join("")}</ul>
    ${pager(range, "related-" + category, title)}`;
}
export function renderAigStructureMembership(workspace, object, view) {
  if (!view?.query) return "";
  const lists = related(workspace, view, object, "block") + related(workspace, view, object, "reconvergence");
  return `${scopeSummary(workspace)}<p class="details-empty">Reconvergence links use the two witness paths. ${view.status === "partial" ? "Coverage is partial." : ""}</p>
    ${lists || '<p class="details-empty">No related results found in this scope.</p>'}`;
}
