import { CELL_MAPPING_CHANGES } from "../contracts/provider_snapshot.js";
import { readErrorField } from "../foundation/log_details.js";

export const MAPPING_IMPORT_MAX_BYTES = 32 * 1024 * 1024;
const pageSize = 50;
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

// Presentation and file decoding only. The application validates mapping JSON,
// owns snapshot/Focused scheduling, and reports original failures to Process Log.
export function createMappingComparePanel({ parent, onFocus, onImport, onFailure } = {}) {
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
  let buckets = new Map(), pages = new Map(), removers = [], pairIdentity;
  const log = document.getElementById?.("processLogList"), diagnostics = document.getElementById?.("diagnosticsDrawer");
  const otherDrawers = [log, diagnostics].filter(Boolean);
  const observer = document.defaultView?.MutationObserver && new document.defaultView.MutationObserver(() => {
    if (otherDrawers.some(drawer => !drawer.hidden)) hide();
  });
  function hide() {
    observer?.disconnect(); element.hidden = true; toggle.setAttribute("aria-expanded", "false");
  }
  function closeDetails() {
    hide(); toggle.focus?.();
  }
  function toggleDetails() {
    if (!element.hidden) { closeDetails(); return; }
    if (log && !log.hidden) document.getElementById("closeProcessLogButton")?.click();
    if (diagnostics && !diagnostics.hidden) document.getElementById("closeDiagnosticsButton")?.click();
    for (const drawer of otherDrawers) observer?.observe(drawer, { attributes: true, attributeFilter: ["hidden"] });
    element.hidden = false; toggle.setAttribute("aria-expanded", "true"); filter.focus?.();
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
  function bind(target, event, listener) {
    target.addEventListener(event, listener); removers.push(() => target.removeEventListener(event, listener));
  }
  async function focus(id, button) {
    if (disposed || button.disabled || !onFocus) return;
    const revision = generation, ticket = ++focusTicket;
    button.disabled = true; status.textContent = "";
    try { await onFocus(id); }
    catch (error) {
      if (!disposed && generation === revision && ticket === focusTicket && !cancelled(error)) {
        status.textContent = "Could not focus this mapping group. See Process Log.";
        report(error, "compare.mapping.focus", { groupId: clip(id) });
      }
    } finally { if (!disposed && generation === revision) button.disabled = false; }
  }
  function drawGroups(focusKind) {
    for (const remove of removers) remove(); removers = []; groups.replaceChildren();
    for (const kind of CELL_MAPPING_CHANGES) {
      if (filter.value !== "all" && filter.value !== kind) continue;
      const rows = buckets.get(kind) || [], section = document.createElement("section"), title = document.createElement("h4");
      section.setAttribute("data-mapping-kind", kind); title.textContent = `${symbols[kind]} ${labels[kind]} (${rows.length})`; section.append(title);
      const page = Math.min(pages.get(kind) || 0, Math.max(0, Math.ceil(rows.length / pageSize) - 1)); pages.set(kind, page);
      const list = document.createElement("ul");
      for (const group of rows.slice(page * pageSize, (page + 1) * pageSize)) {
        const row = document.createElement("li"), button = document.createElement("button");
        const fromCount = group.from?.length || 0, toCount = group.to?.length || 0;
        button.type = "button"; button.setAttribute("data-mapping-group", group.id);
        button.setAttribute("data-mapping-from-count", String(fromCount)); button.setAttribute("data-mapping-to-count", String(toCount));
        const names = document.createElement("span"), counts = document.createElement("small");
        names.textContent = `${groupLabel(group.from)} → ${groupLabel(group.to)}`;
        counts.textContent = `${fromCount} → ${toCount} cells`;
        button.title = `Focus ${clip(group.id)} · ${names.textContent} · ${counts.textContent}`;
        button.append(names, counts);
        button.disabled = !onFocus; bind(button, "click", () => focus(group.id, button)); row.append(button); list.append(row);
      }
      if (!rows.length) { const empty = document.createElement("li"); empty.textContent = "No changes"; list.append(empty); }
      section.append(list);
      if (rows.length > pageSize) {
        const range = document.createElement("span"); range.textContent = `${page * pageSize + 1}–${Math.min((page + 1) * pageSize, rows.length)} of ${rows.length}`;
        section.append(range);
        for (const [direction, offset] of [["Previous", -1], ["Next", 1]]) {
          const button = document.createElement("button"); button.type = "button"; button.textContent = direction;
          button.setAttribute("data-mapping-page", kind + ":" + direction.toLowerCase());
          button.disabled = page + offset < 0 || (page + offset) * pageSize >= rows.length;
          bind(button, "click", () => { if (!disposed && !button.disabled) { pages.set(kind, page + offset); drawGroups(kind); } }); section.append(button);
        }
      }
      groups.append(section);
      if (kind === focusKind) list.querySelector?.("button")?.focus();
    }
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
        for (const remove of removers) remove(); removers = []; groups.replaceChildren(); buckets.clear(); pages.clear(); return;
      }
      input.disabled = !onImport; status.textContent = ""; pair.title = pair.textContent = clip(pairLabel, 1024);
      source.textContent = `结构映射来源：${sourceLabel(mapping)}（非形式化等价证明）`;
      summary.textContent = [direction, sourceLabel(mapping)].filter(Boolean).join(" · ");
      toggle.title = pair.textContent + " · " + source.textContent;
      if (pairIdentity !== pairLabel) {
        pairIdentity = pairLabel; filter.value = "all"; pages.clear(); body.scrollTop = 0;
      }
      buckets = new Map(CELL_MAPPING_CHANGES.map(kind => [kind, []]));
      for (const group of mapping?.groups || []) if (buckets.has(group.change)) buckets.get(group.change).push(group);
      element.setAttribute("data-compact", String([...buckets.values()].every(rows => rows.length <= 1)));
      drawSlack(slackComparison); drawGroups();
    },
    dispose() {
      if (disposed) return;
      disposed = true; generation++; importTicket++; focusTicket++;
      input.removeEventListener("change", importFile); for (const remove of removers) remove();
      hide(); toggle.removeEventListener("click", toggleDetails); close.removeEventListener("click", closeDetails);
      filter.removeEventListener("change", applyFilter); toggle.remove();
      removers = []; buckets.clear(); pages.clear(); element.remove();
    }
  });
}
