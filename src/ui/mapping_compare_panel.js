import { CELL_MAPPING_CHANGES } from "../contracts/provider_snapshot.js";
import { readErrorField } from "../foundation/log_details.js";

export const MAPPING_IMPORT_MAX_BYTES = 32 * 1024 * 1024;
const pageSize = 50;
const labels = Object.freeze({ added: "Added", removed: "Removed", replaced: "Replaced", rewired: "Rewired", restructured: "Restructured" });
const cancelled = error => readErrorField(error, "name") === "AbortError" || readErrorField(error, "code") === "CANCELLED";
const clip = (value, limit = 256) => typeof value === "string" ? value.slice(0, limit) : "";
const failure = (message, code, cause) => Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code });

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
  importLabel.textContent = "Import JSON mapping "; input.type = "file"; input.accept = ".json,application/json";
  input.setAttribute("data-mapping-import", ""); input.setAttribute("aria-label", "Import JSON mapping"); input.disabled = !onImport;
  status.setAttribute("data-mapping-status", ""); status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite");
  importLabel.append(input); element.append(heading, pair, source, slack, groups, importLabel, status); parent.append(element);
  let disposed = false, generation = 0, importTicket = 0, focusTicket = 0;
  let buckets = new Map(), pages = new Map(), removers = [];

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
  function drawGroups() {
    for (const remove of removers) remove(); removers = []; groups.replaceChildren();
    for (const kind of CELL_MAPPING_CHANGES) {
      const rows = buckets.get(kind) || [], section = document.createElement("section"), title = document.createElement("h4");
      section.setAttribute("data-mapping-kind", kind); title.textContent = `${labels[kind]} (${rows.length})`; section.append(title);
      const page = Math.min(pages.get(kind) || 0, Math.max(0, Math.ceil(rows.length / pageSize) - 1)); pages.set(kind, page);
      const list = document.createElement("ul");
      for (const group of rows.slice(page * pageSize, (page + 1) * pageSize)) {
        const row = document.createElement("li"), button = document.createElement("button");
        const fromCount = group.from?.length || 0, toCount = group.to?.length || 0;
        button.type = "button"; button.setAttribute("data-mapping-group", group.id);
        button.setAttribute("data-mapping-from-count", String(fromCount)); button.setAttribute("data-mapping-to-count", String(toCount));
        button.textContent = `${clip(group.id)} · ${fromCount} → ${toCount} cells`;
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
          bind(button, "click", () => { if (!disposed && !button.disabled) { pages.set(kind, page + offset); drawGroups(); } }); section.append(button);
        }
      }
      groups.append(section);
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
  return Object.freeze({ element,
    render({ mapping, slackComparison, pairLabel = "" } = {}) {
      if (disposed) return;
      generation++; focusTicket++; importTicket++;
      element.hidden = !mapping;
      if (!mapping) {
        input.disabled = true; status.textContent = ""; pair.textContent = source.textContent = slack.textContent = "";
        slack.removeAttribute("data-slack-delta");
        for (const remove of removers) remove(); removers = []; groups.replaceChildren(); buckets.clear(); pages.clear(); return;
      }
      input.disabled = !onImport; status.textContent = ""; pair.textContent = clip(pairLabel, 1024);
      source.textContent = `结构映射来源：${sourceLabel(mapping)}（非形式化等价证明）`;
      buckets = new Map(CELL_MAPPING_CHANGES.map(kind => [kind, []])); pages = new Map();
      for (const group of mapping?.groups || []) if (buckets.has(group.change)) buckets.get(group.change).push(group);
      drawSlack(slackComparison); drawGroups();
    },
    dispose() {
      if (disposed) return;
      disposed = true; generation++; importTicket++; focusTicket++;
      input.removeEventListener("change", importFile); for (const remove of removers) remove();
      removers = []; buckets.clear(); pages.clear(); element.remove();
    }
  });
}
