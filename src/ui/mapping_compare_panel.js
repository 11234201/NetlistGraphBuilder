import { CELL_MAPPING_CHANGES } from "../contracts/provider_snapshot.js";
import { readErrorField } from "../foundation/log_details.js";
import { mountContinuousList } from "./continuous_list.js";

export const MAPPING_IMPORT_MAX_BYTES = 32 * 1024 * 1024;
const labels = Object.freeze({ added: "Added", removed: "Removed", replaced: "Replaced", rewired: "Rewired", restructured: "Restructured" });
const symbols = Object.freeze({ added: "+", removed: "−", replaced: "⇄", rewired: "↝", restructured: "⤨" });
const cancelled = error => readErrorField(error, "name") === "AbortError" || readErrorField(error, "code") === "CANCELLED";
const clip = (value, limit = 256) => typeof value === "string" ? value.slice(0, limit) : "";
const failure = (message, code, cause) => Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code });
function groupLabel(refs) {
  if (!refs?.length) return "—";
  const first = refs[0], name = clip(first.displayName || first.canonicalId);
  return refs.length === 1 ? name : name + " +" + (refs.length - 1);
}
function groupText(group) {
  let text = group.id, previous;
  for (const refs of [group.from, group.to]) {
    for (const ref of refs || []) {
      if (ref.canonicalId !== previous) text += " " + ref.canonicalId;
      if (ref.displayName && ref.displayName !== ref.canonicalId) text += " " + ref.displayName;
      previous = ref.canonicalId;
    }
  }
  return text;
}

// Focused navigation may publish a fresh analysis with the same mapping
// groups. Preserve each unaffected list, including its focused DOM nodes.
function sameRows(rows, next) {
  const sameSide = (a = [], b = []) => a.length === b.length && a.every((ref, i) =>
    ref.canonicalId === b[i].canonicalId && ref.displayName === b[i].displayName && ref.escaped === b[i].escaped);
  return rows === next || rows.length === next.length && rows.every((row, i) => row === next[i] ||
    row.id === next[i].id && sameSide(row.from, next[i].from) && sameSide(row.to, next[i].to));
}

// Presentation and file decoding only. The application validates mapping JSON,
// owns snapshot/Focused scheduling, and reports original failures to Process Log.
export function createMappingComparePanel({ parent, onFocus, onImport, onFailure, mountList = mountContinuousList } = {}) {
  if (!parent?.ownerDocument?.createElement) throw new TypeError("Mapping Compare requires a mounted parent");
  for (const callback of [onFocus, onImport, onFailure])
    if (callback !== undefined && typeof callback !== "function") throw new TypeError("Mapping Compare callbacks must be functions");
  const document = parent.ownerDocument;
  const element = document.createElement("section"), heading = document.createElement("h3");
  const pair = document.createElement("p"), source = document.createElement("p"), slack = document.createElement("p");
  const groups = document.createElement("div"), importLabel = document.createElement("label"), input = document.createElement("input");
  const status = document.createElement("p");
  element.className = "mapping-compare-panel"; element.hidden = true; element.setAttribute("aria-label", "Mapping Compare");
  heading.textContent = "Mapping Compare"; pair.setAttribute("data-mapping-pair", ""); source.setAttribute("data-mapping-source", "");
  slack.setAttribute("data-mapping-slack", ""); groups.className = "mapping-compare-groups";
  importLabel.textContent = "Import JSON mapping…"; input.type = "file"; input.accept = ".json,application/json";
  input.setAttribute("data-mapping-import", ""); input.setAttribute("aria-label", "Import JSON mapping"); input.disabled = !onImport;
  status.setAttribute("data-mapping-status", ""); status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite");
  const toggle = document.createElement("button"), summary = document.createElement("span"), label = document.createElement("span");
  toggle.type = "button"; toggle.className = "mini-button mapping-toggle"; toggle.id = "toggleMappingButton"; toggle.hidden = true;
  toggle.setAttribute("aria-controls", "mappingDrawer"); toggle.setAttribute("aria-expanded", "false");
  label.textContent = "Mapping Compare"; toggle.append(label, summary); parent.append(toggle);
  const header = document.createElement("header"), close = document.createElement("button"), filter = document.createElement("select");
  filter.setAttribute("data-mapping-filter", ""); filter.setAttribute("aria-label", "Filter mapping changes");
  for (const kind of ["all", ...CELL_MAPPING_CHANGES]) {
    const option = document.createElement("option"); option.value = kind; option.textContent = labels[kind] || "All changes";
    filter.append(option);
  }
  filter.value = "all";
  close.id = "closeMappingButton"; close.type = "button"; close.className = "square-button";
  close.textContent = "×"; close.setAttribute("aria-label", "Close mapping details");
  importLabel.append(input); header.append(heading, pair, source, filter, importLabel, close);
  const body = document.createElement("div");
  body.className = "mapping-body"; body.append(status, slack, groups);
  element.id = "mappingDrawer"; element.append(header, body);
  (parent.closest?.(".app-shell") || parent).append(element);
  let disposed = false, generation = 0, importTicket = 0, focusTicket = 0;
  const columns = new Map();
  let pairIdentity, context;
  const log = document.getElementById?.("processLogList"), diagnostics = document.getElementById?.("diagnosticsDrawer");
  const otherDrawers = [log, diagnostics].filter(Boolean);
  const observer = document.defaultView?.MutationObserver && new document.defaultView.MutationObserver(() => {
    if (otherDrawers.some(drawer => !drawer.hidden)) hide();
  });
  function hide() {
    observer?.disconnect(); element.hidden = true; toggle.setAttribute("aria-expanded", "false");
    for (const column of columns.values()) unmount(column);
  }
  function closeDetails() {
    hide(); toggle.focus?.();
  }
  function toggleDetails() {
    if (!element.hidden) { closeDetails(); return; }
    if (log && !log.hidden) document.getElementById("closeProcessLogButton")?.click();
    if (diagnostics && !diagnostics.hidden) document.getElementById("closeDiagnosticsButton")?.click();
    for (const drawer of otherDrawers) observer?.observe(drawer, { attributes: true, attributeFilter: ["hidden"] });
    element.hidden = false; toggle.setAttribute("aria-expanded", "true"); drawGroups(); filter.focus?.();
  }
  function applyFilter() { body.scrollTop = 0; drawGroups(); }
  toggle.addEventListener("click", toggleDetails); close.addEventListener("click", closeDetails);
  filter.addEventListener("change", applyFilter);

  function report(error, operation, details = {}) {
    if (cancelled(error)) return;
    const rawCode = readErrorField(error, "code"), code = typeof rawCode === "string" && rawCode !== "[Unreadable]" ? clip(rawCode) : operation + "-failed";
    try { onFailure?.(error, { operation, code, retainedPreviousMapping: true, ...details }); }
    catch { /* Diagnostics cannot replace the original asynchronous failure. */ }
  }
  async function focus(event) {
    const button = event.target.closest("[data-mapping-group]");
    if (disposed || element.hidden || !button || button.disabled || !onFocus) return;
    const id = button.getAttribute("data-mapping-group");
    const revision = generation, ticket = ++focusTicket;
    button.disabled = true; status.textContent = "";
    try { await onFocus(id); }
    catch (error) {
      if (!disposed && generation === revision && ticket === focusTicket && !cancelled(error)) {
        status.textContent = "Could not focus this mapping group. See Process Log.";
        report(error, "compare.mapping.focus", { ...context, groupId: clip(id) });
      }
    } finally { button.disabled = false; }
  }
  groups.addEventListener("click", focus);
  function groupRow(group) {
    const row = document.createElement("li"), button = document.createElement("button");
    const fromCount = group.from?.length || 0, toCount = group.to?.length || 0;
    button.type = "button"; button.setAttribute("data-mapping-group", group.id);
    button.setAttribute("data-mapping-from-count", String(fromCount)); button.setAttribute("data-mapping-to-count", String(toCount));
    const names = document.createElement("span"), counts = document.createElement("small");
    names.textContent = groupLabel(group.from) + " → " + groupLabel(group.to);
    counts.textContent = fromCount + " → " + toCount + " cells";
    button.title = "Focus " + clip(group.id) + " · " + names.textContent + " · " + counts.textContent;
    button.append(names, counts);
    button.disabled = !onFocus;
    row.append(button);
    return row;
  }
  function unmount(column) {
    column.list?.destroy();
    column.section?.remove();
    column.section = column.list = null;
  }
  function mount(column, before) {
    const { rows, state, kind } = column;
    const section = column.section = document.createElement("section"), title = document.createElement("h4");
    section.setAttribute("data-mapping-kind", kind);
    title.setAttribute("data-list-sticky", "");
    title.textContent = symbols[kind] + " " + labels[kind] + " (" + rows.length + ")";
    section.append(title);
    groups.insertBefore(section, before);
    if (rows.length <= 1) {
      const list = document.createElement("ul");
      const row = rows.length ? groupRow(rows[0]) : document.createElement("li");
      if (!rows.length) row.textContent = "No changes";
      list.append(row);
      section.append(list);
      return;
    }
    const host = document.createElement("div");
    section.append(host);
    column.list = mountList(host, {
      label: labels[kind] + " mapping groups", placeholder: "Group or cell", tag: "ul",
      scrollRoot: section, state, count: rows.length, estimate: 32,
      keyAt: i => rows[i].id, findKey: key => rows.findIndex(group => group.id === key),
      textAt: i => groupText(rows[i]), renderRow: i => groupRow(rows[i]),
      onError: ({ error, ref: _ref, ...range }) => report(error, "compare.mapping.list", {
        ...context, change: kind, ...range, groupId: clip(rows[range.start]?.id)
      })
    });
  }
  function drawGroups() {
    if (element.hidden) return;
    let before = null;
    for (const kind of [...CELL_MAPPING_CHANGES].reverse()) {
      const column = columns.get(kind);
      if (filter.value !== "all" && filter.value !== kind) unmount(column);
      else {
        if (!column.section) mount(column, before);
        before = column.section;
      }
    }
  }
  function updateColumns(mapping) {
    for (const kind of CELL_MAPPING_CHANGES) {
      const rows = mapping.changes?.[kind] || (mapping.groups || []).filter(group => group.change === kind);
      const old = columns.get(kind);
      if (old && sameRows(old.rows, rows)) continue;
      if (old) unmount(old);
      const state = rows.length > 1 ? old?.state || {} : {};
      if (state.beforeFilter) {
        const previous = old.rows[state.beforeFilter.index]?.id;
        const index = rows.findIndex(group => group.id === previous);
        if (index >= 0) state.beforeFilter.index = index;
        else delete state.beforeFilter;
      }
      columns.set(kind, { kind, rows, state });
    }
    element.setAttribute("data-compact", String([...columns.values()].every(column => column.rows.length <= 1)));
    drawGroups();
  }
  function sourceLabel(mapping) {
    if (!["provider", "mixed", "json"].includes(mapping?.source))
      return (mapping?.origin === "json" ? "JSON Mapping unavailable; " : "") + "Structural heuristics";
    const explicit = mapping.origin === "json" || mapping.source === "json" ? "JSON Mapping" : "Provider Mapping";
    return explicit + (mapping.source === "mixed" ? " + Structural heuristics" : "");
  }
  function drawSlack(value) {
    slack.removeAttribute("data-slack-delta");
    const contextValid = typeof value?.corner === "string" && value.corner && typeof value?.mode === "string" && value.mode && value.unit === "ns";
    if (value?.comparable !== true || !contextValid || ![value.left, value.right, value.delta].every(Number.isFinite)) {
      slack.textContent = "Worst path slack comparison unavailable" + (value?.reason ? ": " + clip(value.reason, 512) : ""); return;
    }
    const number = value => String(Number(value.toPrecision(6)));
    const delta = (value.delta > 0 ? "+" : "") + number(value.delta);
    slack.textContent = `Worst path slack · ${clip(value.corner)} / ${clip(value.mode)} · A ${number(value.left)} ns · B ${number(value.right)} ns · Δ ${delta} ns (same STA context; paths are independent)`;
    slack.setAttribute("data-slack-delta", number(value.delta));
  }
  async function importFile() {
    if (disposed || input.disabled || !onImport) return;
    const file = input.files?.[0]; input.value = "";
    if (!file) return;
    const revision = generation, ticket = ++importTicket;
    const current = () => !disposed && generation === revision && importTicket === ticket;
    const metadata = { fileName: clip(file.name).replace(/[\x00-\x1f\x7f]/g, ""),
      ...(Number.isSafeInteger(file.size) && file.size >= 0 ? { fileSize: file.size } : {}) };
    input.disabled = true; status.textContent = "Reading mapping file…";
    try {
      if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAPPING_IMPORT_MAX_BYTES)
        throw failure("Mapping JSON file exceeds the 32 MiB limit", "compare.mapping-file-too-large");
      const buffer = await file.arrayBuffer();
      if (!current()) return;
      if (buffer.byteLength > MAPPING_IMPORT_MAX_BYTES) throw failure("Mapping JSON file exceeds the 32 MiB limit", "compare.mapping-file-too-large");
      let text;
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(buffer)); }
      catch (cause) { throw failure("Mapping JSON file is not valid UTF-8", "compare.mapping-file-invalid-utf8", cause); }
      if (!current()) return;
      await onImport(text);
      if (current()) status.textContent = "Mapping file read";
    } catch (error) {
      if (current() && cancelled(error)) status.textContent = "";
      if (current() && !cancelled(error)) {
        status.textContent = "Could not import mapping. Previous comparison retained.";
        report(error, "compare.mapping.import", metadata);
      }
    } finally { if (current()) input.disabled = false; }
  }
  input.addEventListener("change", importFile);
  return Object.freeze({ element, toggle,
    render({ mapping, slackComparison, pairLabel = "", direction = "" } = {}) {
      if (disposed) return;
      generation++; focusTicket++; importTicket++;
      toggle.hidden = !mapping;
      if (!mapping) {
        hide(); pairIdentity = undefined; summary.textContent = ""; toggle.title = "";
        input.disabled = true; status.textContent = ""; pair.textContent = source.textContent = slack.textContent = "";
        slack.removeAttribute("data-slack-delta");
        columns.clear(); context = null; return;
      }
      input.disabled = !onImport; status.textContent = ""; pair.title = pair.textContent = clip(pairLabel, 1024);
      source.textContent = `结构映射来源：${sourceLabel(mapping)}（非形式化等价证明）`;
      summary.textContent = [direction, sourceLabel(mapping)].filter(Boolean).join(" · ");
      toggle.title = pair.textContent + " · " + source.textContent;
      const identity = JSON.stringify([pairLabel, direction, mapping.from, mapping.to]);
      if (pairIdentity !== identity) {
        for (const column of columns.values()) unmount(column);
        columns.clear();
        pairIdentity = identity; filter.value = "all"; body.scrollTop = groups.scrollLeft = 0;
      }
      context = { designId: mapping.from?.designId, fromRevision: mapping.from?.sourceRevision, toRevision: mapping.to?.sourceRevision };
      drawSlack(slackComparison); updateColumns(mapping);
    },
    dispose() {
      if (disposed) return;
      disposed = true; generation++; importTicket++; focusTicket++;
      input.removeEventListener("change", importFile); groups.removeEventListener("click", focus);
      hide(); toggle.removeEventListener("click", toggleDetails); close.removeEventListener("click", closeDetails);
      filter.removeEventListener("change", applyFilter); toggle.remove();
      columns.clear(); element.remove();
    }
  });
}
