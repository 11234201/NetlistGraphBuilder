import { createProcessLog } from "../app/processLog.js";
import { renderProcessLogEntries } from "./processLogPanel.js";
import { installRuntimeErrorHandlers } from "./runtime_error_controller.js";
import { errorMessage } from "../foundation/log_details.js";

export function createProcessLogController({ elements, setStatus, copyText, downloadText, exportLog, windowTarget, capacity = 500 }) {
  if (typeof setStatus !== "function" || typeof copyText !== "function" || typeof downloadText !== "function") {
    throw new Error("Process Log controller requires status, copy and download ports");
  }
  const log = createProcessLog({ capacity });
  let notifying = false;
  // Observers see classifications only, before a clear, navigation or eviction
  // can remove a diagnostic. Never publish messages, identifiers or payloads.
  function notify(level, code) {
    if (notifying || typeof windowTarget?.CustomEvent !== "function") return;
    try {
      notifying = true;
      windowTarget.dispatchEvent(new windowTarget.CustomEvent("ngb:process-log", {
        detail: { level, code: typeof code === "string" && /^[\w.-]{1,96}$/.test(code) ? code : "unclassified" }
      }));
    } catch { /* An observer must not affect logging or error recovery. */ }
    finally { notifying = false; }
  }
  let reportedErrors = new WeakMap();
  const filters = () => ({ level: elements.levelFilter.value, phase: elements.phaseFilter.value });
  let hiddenError, savedFilters, designSequence;

  function designWarnings({ sequence, warningCount }) {
    if (!elements.designWarnings) return;
    designSequence = warningCount && log.hasEntry(sequence) ? sequence : undefined;
    elements.designWarnings.hidden = !designSequence;
    elements.designWarnings.textContent = designSequence ? `Parse warnings (${warningCount})` : "";
  }

  function revealWithReturn(sequence) {
    if (!log.hasEntry(sequence)) return;
    savedFilters ??= filters();
    revealFailures([sequence]);
  }
  elements.hiddenError?.addEventListener("click", () => revealWithReturn(hiddenError));
  elements.designWarnings?.addEventListener("click", () => revealWithReturn(designSequence));
  elements.restoreFilters?.addEventListener("click", () => {
    if (!savedFilters) return;
    elements.levelFilter.value = savedFilters.level;
    elements.phaseFilter.value = savedFilters.phase;
    savedFilters = null;
    render();
    elements.levelFilter.focus?.();
  });

  function render(changedSequence) {
    elements.count.textContent = String(log.size);
    if (designSequence && !log.hasEntry(designSequence)) designWarnings({});
    if (hiddenError && !log.hasEntry(hiddenError)) hiddenError = null;
    const list = elements.list;
    if (list.hidden) return;
    const entries = log.entries(filters());
    if (hiddenError && entries.some(entry => entry.sequence === hiddenError)) hiddenError = null;
    if (elements.hiddenError) elements.hiddenError.hidden = !hiddenError;
    if (elements.restoreFilters) elements.restoreFilters.hidden = !savedFilters;
    if (!entries.length || !list.firstElementChild?.hasAttribute("data-log-sequence")) {
      list.innerHTML = renderProcessLogEntries(entries);
    } else {
      // Normal append/progress updates retain the live DOM (including the
      // user's text selection in a stack trace). Reconcile on a filter change.
      const current = new Map(Array.from(list.children, row => [Number(row.dataset.logSequence), row]));
      const keep = new Set(entries.map(entry => entry.sequence));
      const rebuild = !Number.isInteger(changedSequence);
      // Rows and list need not share an offset parent. Save the first surviving
      // visible line before eviction or a filter change, in viewport coordinates.
      let anchor;
      if (!elements.autoScroll.checked && (rebuild || !keep.has(current.keys().next().value))) {
        const viewport = list.getBoundingClientRect();
        for (const [sequence, row] of current) {
          if (!keep.has(sequence)) continue;
          const box = row.getBoundingClientRect();
          if (box.top >= viewport.bottom) break;
          if (box.bottom > viewport.top) { anchor = { sequence, top: box.top }; break; }
        }
      }
      for (const [sequence, row] of current) if (!keep.has(sequence)) row.remove();
      let before = list.firstElementChild;
      for (const entry of entries) {
        const row = current.get(entry.sequence);
        if (!row) {
          if (before) before.insertAdjacentHTML("beforebegin", renderProcessLogEntries([entry]));
          else list.insertAdjacentHTML("beforeend", renderProcessLogEntries([entry]));
          continue;
        }
        before = row.nextElementSibling;
        if (!rebuild && entry.sequence !== changedSequence) continue;
        const expanded = row.querySelector("details[open]");
        const focused = row.contains(list.ownerDocument.activeElement);
        row.insertAdjacentHTML("afterend", renderProcessLogEntries([entry]));
        const replacement = row.nextElementSibling;
        row.remove();
        const details = replacement.querySelector("details");
        if (expanded && details) details.open = true;
        if (focused) replacement.querySelector("summary")?.focus({ preventScroll: true });
      }
      if (anchor) {
        const row = list.querySelector(`[data-log-sequence="${anchor.sequence}"]`);
        list.scrollTop += row.getBoundingClientRect().top - anchor.top;
      }
    }
    if (elements.autoScroll.checked) list.scrollTop = list.scrollHeight;
  }

  function toggle(forceOpen = null) {
    const open = forceOpen === null ? elements.list.hidden : Boolean(forceOpen);
    elements.list.hidden = !open;
    elements.controls.hidden = !open;
    elements.toggleButton.setAttribute("aria-expanded", String(open));
    if (open) render();
  }

  async function copy() {
    try {
      const snapshot = log.jsonLineReader(filters());
      const text = Array.from({ length: snapshot.total }, (_, i) => snapshot.read(i)).join("\n");
      await copyText(text);
      setStatus(`Copied ${snapshot.total} log entry(s)`);
    } catch (error) {
      const message = `Copy log failed: ${errorMessage(error)}`;
      append("error", "export", message, { error, operation: "copy-log", code: "export.copy-log-failed", recovery: "retained-log" });
      setStatus(message);
    }
  }

  function exportEntries({ capture = false, signal, selection = filters() } = {}) {
    function commit(text, count) {
      const name = "netlist-process-log.jsonl", mime = "application/x-ndjson";
      if (capture) return { text, name, mime };
      downloadText(text + (text ? "\n" : ""), name, mime);
      setStatus(`Exported ${count} log entry(s)`);
    }
    function fail(error, context) {
      const message = `Export log failed: ${errorMessage(error)}`;
      append("error", "export", message, { ...context, error, operation: "export-log", code: "export.log-failed" });
      setStatus(message);
    }
    if (exportLog) return exportLog({ log, filters: selection, capture, signal, commit, fail });
    try { return commit(log.toJsonLines(selection), log.entries(selection).length); }
    catch (error) {
      if (capture) throw error;
      fail(error);
    }
  }

  function clear() {
    log.clear();
    savedFilters = null;
    hiddenError = null;
    reportedErrors = new WeakMap();
    render();
    setStatus("Process Log cleared");
  }

  elements.toggleButton.addEventListener("click", () => toggle());
  const filterChanged = () => { savedFilters = null; render(); };
  elements.levelFilter.addEventListener("change", filterChanged);
  elements.phaseFilter.addEventListener("change", filterChanged);
  elements.copyButton.addEventListener("click", copy);
  elements.exportButton.addEventListener("click", () => exportEntries());
  elements.clearButton.addEventListener("click", clear);

  function append(level, phase, message, details, options = {}) {
    if (options.onlyIfUnreported && details?.error && log.correlate(reportedErrors.get(details.error),details)) {
      const sequence = reportedErrors.get(details.error);
      render(sequence);
      return sequence;
    }
    const entry = options.progressKey
      ? log.progress({ level, phase, message, details, key: options.progressKey })
      : log.append({ level, phase, message, details });
    if (level === "warning" || level === "error") notify(entry.level, entry.details?.code);
    if (["warning", "error"].includes(level) && details?.error &&
        (typeof details.error === "object" || typeof details.error === "function")) reportedErrors.set(details.error, entry.sequence);
    if (level === "error") {
      const selected = filters();
      if ((selected.level && selected.level !== level) || (selected.phase && selected.phase !== entry.phase))
        hiddenError = entry.sequence;
    }
    if (level === "error" && elements.list.hidden) toggle(true);
    else render(entry.sequence);
    return entry.sequence;
  }

  function revealFailures(sequences) {
    // A cleared or evicted diagnostic must never jump to a different batch.
    const requested = new Set(sequences);
    const target = log.entries().find(entry => requested.has(entry.sequence));
    if (!target) {
      setStatus("These import errors are no longer in Log.");
      return;
    }
    elements.levelFilter.value = target.level;
    elements.phaseFilter.value = "";
    toggle(true);
    const row = elements.list.querySelector(`[data-log-sequence="${target.sequence}"]`);
    const details = row?.querySelector("details");
    if (details) details.open = true;
    details?.querySelector("summary")?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest" });
  }
  const dispose = installRuntimeErrorHandlers({
    target: windowTarget,
    wasReported: (error) => log.hasEntry(reportedErrors.get(error)),
    report: (message, details) => {
      append("error", "runtime", message, details);
      setStatus(message);
    }
  });

  notify("info", "log.ready");
  return Object.freeze({
    append,
    designWarnings,
    revealFailures,
    dispose,
    render,
    toggle,
    copy,
    export: exportEntries,
    clear,
    model: log
  });
}
