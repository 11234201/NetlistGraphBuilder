import { escapeAttr as attr, escapeHtml as html, renderDefinitionRows } from "./html.js";
import { aigObjectLabel } from "./aig_object_label.js";
import { aigDefinitionRef, aigSignalText } from "../contracts/aig_identity.js";
import { analysisPageOf, analysisStatusText, hasAnalysisResults } from "./analysis_display.js";
import { AIG_PANEL_PAGE_SIZE, aigFilter, aigList, aigTabs } from "./aig_panel_display.js";

const RELATED_SIZE = 20;
const names = { xor: "XOR2", xnor: "XNOR2", mux: "MUX2" };
const reasonNames = { "work-limit": "work budget", "cut-limit": "cuts per node", "cut-cache-limit": "cut cache",
  "result-limit": "result count", "reach-node-limit": "downstream search size", "witness-limit": "stored paths", "detail-node-limit": "path union size", "block-node-limit": "block size" };
function label(workspace, id) {
  const object = workspace.query.nodeById.get(id);
  if (!object) return id;
  const source = aigDefinitionRef(object);
  const text = aigObjectLabel(object);
  return source && object.label !== source.id ? `${text} · ${source.id} (${id})` : text;
}
const node = (workspace, id, text = label(workspace, id)) => `<button type="button" class="selection-link" data-aig-select="${attr(id)}">${html(text)}</button>`;
const literalName = name => /^[\p{L}_$][\p{L}\p{N}_$./\[\]-]*$/u.test(name) ? name : JSON.stringify(name);
function formulaSignals(workspace, result) {
  const ids = [result.rootId, ...result.inputIds];
  const refs = new Map(ids.map(id => [id, aigDefinitionRef(workspace.query.nodeById.get(id))]));
  const sourceIds = new Set([...refs.values()].map(ref => ref?.id));
  const internal = id => sourceIds.has(id) || !refs.get(id) ? `internal(${id})` : id;
  const definitions = [];
  for (const [id, ref] of refs) {
    if (!ref?.inverted) continue;
    const source = literalName(ref.id);
    definitions.push(`${internal(id)} = ¬${refs.has(ref.id) ? "source(" + source + ")" : source}`);
  }
  function signalLabel(id) {
    const ref = refs.get(id);
    if (ref && !ref.inverted) return literalName(ref.id);
    if (workspace.query.nodeById.get(id)?.kind === "constant") return "0";
    return internal(id);
  }
  function pinLabel(id) {
    const mapped = workspace.query.nodeById.get(id)?.primaryNameMapping;
    return mapped && !mapped.inverted && mapped.name !== refs.get(id)?.id
      ? signalLabel(id) + " · " + literalName(mapped.name) : signalLabel(id);
  }
  return { signalLabel, pinLabel, definitions };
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

export function revealAigStructureSelection(query, panel, result) {
  const { id, category, kind } = result;
  const type = category === "block" && panel.type !== kind ? "all" : panel.type;
  const page = analysisPageOf(query.list(category, type), id, AIG_PANEL_PAGE_SIZE);
  const reset = panel.selectedId === id ? {} : { detailPage: 0, detailSection: null, detailPages: {}, resultRelatedPages: {} };
  return { ...reset, selectedId: id, ...aigResultList(panel, category, type, Math.max(0, page)) };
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
function detailList(view, section, list) {
  const page = view.detailPages?.[section] ?? (!view.detailSection || view.detailSection === section ? view.detailPage : 0);
  return aigList(view, { id: "detail-" + section, ref: "analysis-details", criteria: view.selectedId,
    tag: "ul", page, section, ...list });
}
function limits(data, subject = "Path union") {
  if (!data?.reasons?.length) return "";
  const causes = data.reasons.map(key => reasonNames[key] || key).join(", ");
  return `<p class="details-empty">${subject} limited by ${html(causes)}.</p>`;
}
function signalText(workspace, id) {
  const signal = workspace.query.nodeById.get(id);
  return signal ? aigSignalText(signal) : id;
}
const relationNames = { "same-root": "Same root", "boundary-input": "Boundary input", "internal-member": "Internal member" };
function resultRow(workspace, result, selectedId, related, relation) {
  return `<li>
    <button type="button" class="aig-analysis-result${result.id === selectedId ? " is-current" : ""}" data-aig-analysis-select="${attr(result.id)}"${related ? " data-aig-related" : ""}${result.id === selectedId ? ' aria-current="true"' : ""}>
    <strong>${html(heading(workspace, result))}</strong><small>${result.category === "block"
      ? `${result.nodeIds.length} AND nodes${relation ? " · " + relationNames[relation] : ""}`
      : `Path A: ${result.paths[0].edgeIds.length} edges · Path B: ${result.paths[1].edgeIds.length} edges`}</small></button></li>`;
}
function resultList(workspace, view, results, list) {
  if (!results.length) return "";
  const block = list.category === "block";
  return aigList(view, { tag: "ul", className: "aig-analysis-list", estimate: 58, count: results.length,
    placeholder: block ? "Filter by root ID or name" : "Filter by stem or merge",
    keyAt: index => results[index].id, findKey: id => results.findIndex(row => row.id === id),
    textAt(index) {
      const result = results[index];
      return block ? names[result.kind] + " " + signalText(workspace, result.rootId)
        : signalText(workspace, result.stemId) + " " + signalText(workspace, result.mergeId);
    },
    renderRow: index => resultRow(workspace, results[index], view.selectedId, list.related, list.relation?.(results[index])),
    ...list });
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
  const settled = hasAnalysisResults(status);
  const block = settled && view.data?.blocks, recon = settled && view.data?.reconvergence;
  const data = category === "block" ? block : recon;
  const results = settled ? view.query?.list(category, view.type) || [] : [];
  const selectedIndex = view.selectedId ? results.findIndex(result => result.id === view.selectedId) : -1;
  const hidden = settled && selectedIndex < 0 && view.query?.get(view.selectedId);
  const filtered = category === "block" && Object.hasOwn(names, view.type);
  const count = part => part ? `${part.results.length}${part.status === "partial" ? " found" : ""}` : "—";
  const roots = view.query?.uniqueRoots;
  const empty = filtered ? `No matching ${names[view.type]} candidates in these results.`
    : data?.status === "partial" ? "None found in the analyzed portion." : "No results in the current analysis.";
  return `<div class="aig-analysis-summary">${scope}<div class="aig-analysis-status" data-aig-analysis-status="${attr(status)}"><strong role="status">${html(analysisStatusText(status))}</strong>
    ${status === "running" ? action("cancel", "Cancel") : action("run", status === "idle" ? "Analyze" : "Analyze again")}</div>
    ${view.error ? `<p class="details-empty">${html(view.error)}</p>` : ""}
    ${aigTabs("analysis-category", "Structure analysis", [["reconvergence", `Reconvergence (${count(recon)})`], ["block", `Blocks (${count(block)})`]], category)}
    <p class="details-empty">${category === "block" ? "Blocks are named at the positive root. Select a block to see what each outgoing edge carries." : "Structural paths; input activation is not evaluated."}</p>
    ${category === "block" && block ? `${aigFilter("structureType", "Root type", [["all", "All types"], ...Object.entries(names)], view.type)}
      <p>${filtered ? `${results.length} of ${block.results.length} candidates · ` : ""}${roots ?? "—"} distinct ${roots === 1 ? "root" : "roots"} overall</p>
      ${filtered ? action("clear-filter", "Clear filter") : ""}` : ""}
    ${limits(block, "Blocks")}${limits(recon, "Reconvergence")}
    ${hidden ? `<p class="details-empty">Current result outside this list. ${action("reveal", "Show current result")}</p>` : ""}
    </div><div class="aig-nav-scroll">${resultList(workspace, view, results, {
      id: "analysis-" + category, ref: "analysis-results", label: "Analysis results", category,
      criteria: category === "block" ? view.type : null, page: view.page, selectedIndex, revealLabel: "Show current result"
    })}${!results.length && settled ? `<p class="details-empty">${empty}</p>` : ""}</div>`;
}

export function renderAigStructureInspector(workspace, view, objectId) {
  const selected = view?.query?.get(view.selectedId);
  if (!selected) return null;
  const previous = objectId && workspace.query.getObject(objectId);
  const back = previous ? `Back to ${html(previous.label || previous.id)}` : "Clear highlight";
  return `<section class="aig-structure-details" data-aig-analysis-inspected="${attr(selected.id)}">
    <header class="inspector-object-header" data-list-sticky>${scopeSummary(workspace)}<h3>${html(heading(workspace, selected))}</h3><div class="aig-analysis-actions">${action("locate", "Locate")}${action("clear", back)}</div></header>
    ${selected.category === "block" ? blockDetails(workspace, selected, view) : reconDetails(workspace, selected, view)}</section>`;
}
function blockDetails(workspace, result, view) {
  const { signalLabel, pinLabel, definitions } = formulaSignals(workspace, result);
  const root = signalLabel(result.rootId);
  const positive = view.query.functionAtUse(result), negative = view.query.functionAtUse(result, true);
  const formula = view.query.formula(positive, signalLabel);
  return `<h4>Function at the positive root</h4><p class="aig-analysis-formula">${html(root)} = ${html(formula)}</p>
    ${definitions.length ? `<p>Source polarity · <code>${html(definitions.join(", "))}</code></p>` : ""}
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
  const count = roots.length + internal.length;
  const keyAt = i => i < roots.length ? roots[i] : internal[i - roots.length];
  const edgeAt = i => workspace.query.edgeById.get(keyAt(i));
  const port = edge => workspace.query.nodeById.get(edge.target).kind === "po" ? "output port" : `input ${edge.slot}`;
  const phase = edge => edge.inverted ? "inverted" : "positive";
  const summary = [
    section !== "taps" && `Root output uses (${roots.length})`,
    (internal.length || section === "taps") && `External uses of internal signals (${internal.length})`
  ].filter(Boolean).join(" · ");
  const list = count ? detailList(view, section, {
    label: "Block uses", className: "aig-source-list", count, keyAt, estimate: 58,
    placeholder: "Filter receiver or input slot",
    textAt(index) {
      const edge = edgeAt(index);
      return [signalText(workspace, edge.target), port(edge), edge.slot, phase(edge),
        index >= roots.length ? signalText(workspace, edge.source) : ""].join(" ");
    },
    renderRow(index) {
      const edge = edgeAt(index), root = index < roots.length;
      const source = root ? "" : `${node(workspace, edge.source)} → `;
      // The first use of a phase may be far outside the mounted range.
      const formula = root ? `<br><code>${formulas[phase(edge)]}</code>` : "";
      return `<li>${source}${node(workspace, edge.target)} · ${port(edge)} · ${phase(edge)} edge${formula}</li>`;
    }
  }) : "";
  return `${choices}<h4>${summary}</h4>${list}`;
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
  const nodeAt = index => section === "union" ? detail.nodeIds[index] : index < first ? a.nodeIds[index] : b.nodeIds[index - first];
  const list = detailList(view, section, {
    label: title, className: "aig-witness-list", count, placeholder: "Filter node ID or name",
    keyAt: i => section === "union" ? nodeAt(i) : JSON.stringify([i < first ? "A" : "B", i < first ? i : i - first, nodeAt(i)]),
    textAt: i => signalText(workspace, nodeAt(i)),
    renderRow(index) {
      if (section === "union") return `<li>${node(workspace, nodeAt(index))}</li>`;
      const branch = index < first ? "A" : "B", path = index < first ? a : b;
      const step = index < first ? index : index - first;
      const edge = step ? workspace.query.edgeById.get(path.edgeIds[step - 1]) : null;
      return `<li><span class="aig-path-${branch.toLowerCase()}">${branch} · ${step}</span> ${step ? edge?.inverted ? "⇢ ¬" : "→" : ""}${node(workspace, nodeAt(index))}</li>`;
    }
  });
  const retry = view.detailStatus === "error" || view.detailStatus === "cancelled";
  return `<dl class="stats-list">${renderDefinitionRows([["Stem", label(workspace, result.stemId)], ["Merge", label(workspace, result.mergeId)],
    ["Path A / B AND depth", result.paths.map((path) => path.andDepth).join(" / ")], ["Path union", detail ? `${detail.nodeIds.length} nodes · ${detail.edgeIds.length} edges (${detail.status})` : view.detailStatus === "running" ? "Computing…" : "Witness paths only"]])}</dl>
    <p class="aig-analysis-legend"><span class="aig-path-a">● Path A</span> <span class="aig-path-b">● Path B</span> · dashed = inverted</p>
    <p class="details-empty">The two paths share only their stem and merge. Other paths in the union are teal; nested pairs remain separate results.</p>
    ${limits(detail)}${view.detailError ? `<p class="details-empty">${html(view.detailError)}</p>` : ""}
    ${view.detailStatus === "cancelled" ? '<p class="details-empty">Path union cancelled.</p>' : ""}
    ${retry ? action("retry-detail", "Retry detail") : ""}
    ${sectionChoices(choices, section)}
    <h4>${title}</h4>${list}
    ${related(workspace, view, result, "block", detail)}`;
}
function related(workspace, view, subject, category, detail) {
  const results = view.query?.relatedTo(subject, category, detail) || [];
  if (!results.length) return "";
  const title = category === "block" ? "Related blocks" : "Related reconvergence";
  const pages = subject.category ? view.resultRelatedPages : view.objectRelatedPages;
  const basis = subject.category === "reconvergence" ? (detail ? "On the path union" : "On the two witness paths")
    : subject.category === "block" ? (category === "block" ? "Role of this root in each block" : "Witness paths through members or boundary signals") : "";
  return `<h4>${title} (${results.length}${view.status === "partial" ? " found" : ""})</h4>
    ${basis ? `<small>${basis}</small>` : ""}
    ${resultList(workspace, view, results, {
      id: (subject.category ? "result-related-" : "object-related-") + category, related: true,
      ref: "analysis-related-" + category, category, label: title, criteria: subject.id,
      relation: row => view.query.blockRelation(subject, row),
      page: pages?.[category], pageSize: RELATED_SIZE
    })}`;
}
export function renderAigStructureMembership(workspace, object, view) {
  if (!view?.query) return "";
  const lists = related(workspace, view, object, "block") + related(workspace, view, object, "reconvergence");
  return `${scopeSummary(workspace)}<p class="details-empty">Reconvergence links use the two witness paths. ${view.status === "partial" ? "Coverage is partial." : ""}</p>
    ${lists || '<p class="details-empty">No related results found in this scope.</p>'}`;
}
