import { LOG_DETAIL_LIMITS, sanitizeLogDetails } from "../foundation/log_details.js";

export const PROCESS_LOG_LEVELS = Object.freeze(["debug", "info", "warning", "error"]);
export const PROCESS_LOG_PHASES = Object.freeze([
  "import", "parse", "timing", "graph", "layout", "render", "navigation", "export", "launcher", "persistence", "runtime"
]);

const LEVEL_SET = new Set(PROCESS_LOG_LEVELS);
const PHASE_SET = new Set(PROCESS_LOG_PHASES);

// An unavailable diagnostic sink must never replace an operation's result.
export function writeProcessLogSafely(log, ...entry) {
  try { return log(...entry); } catch { /* Preserve the original operation. */ }
}

export function createProcessLog(options = {}) {
  const capacity = normalizeCapacity(options.capacity);
  const clock = options.clock || (() => new Date());
  let sequence = 0;
  let entries = [];

  return {
    append(input) {
      const entry = normalizeEntry(input, ++sequence, clock());
      entries.push(entry);
      if (entries.length > capacity) entries = entries.slice(entries.length - capacity);
      return { ...entry, ...(entry.details === undefined ? {} : { details: cloneDetails(entry.details) }) };
    },
    progress(input) {
      const key = String(input?.key || "progress");
      const phase = normalizePhase(input?.phase);
      const last = entries.at(-1);
      if (last?.progressKey === key && last.phase === phase) {
        const updated = normalizeEntry({ ...input, phase, progressKey: key }, last.sequence, clock());
        entries[entries.length - 1] = updated;
        return { ...updated, ...(updated.details === undefined ? {} : { details: cloneDetails(updated.details) }) };
      }
      return this.append({ ...input, phase, progressKey: key });
    },
    clear() {
      entries = [];
    },
    entries(filters = {}) {
      return filterProcessLogEntries(entries, filters);
    },
    correlate(sequence, context) {
      const entry = entries.find(item => item.sequence === sequence);
      if (!entry) return false;
      if (!context?.requestId) return true;
      const {requestId,page,side,graphId,documentId,documentVersion,operation,code} = context;
      const related = Object.fromEntries(Object.entries({
        ...(!entry.details?.requestId && { requestId }), commandRequestId:requestId,
        page,side,graphId,documentId,documentVersion,fileIndex:context.fileIndex,command:context.command ?? operation,code
      }).filter(([,value]) => value != null));
      entry.details = sanitizeLogDetails({...related,...entry.details});
      return true;
    },
    hasEntry(sequence) {
      return entries.some((entry) => entry.sequence === sequence);
    },
    jsonLineReader(filters = {}) {
      // Correlation and progress replace details/entries. A shallow row snapshot
      // pins this export without cloning or exposing the private diagnostics.
      const rows = matchingEntries(entries, filters).map(entry => ({ ...entry }));
      return { total: rows.length, read: index => JSON.stringify(rows[index]) };
    },
    toJsonLines(filters = {}) {
      return this.entries(filters).map((entry) => JSON.stringify(entry)).join("\n");
    },
    get size() {
      return entries.length;
    }
  };
}

export function filterProcessLogEntries(entries, filters = {}) {
  return matchingEntries(entries, filters).map(entry => ({ ...entry, details: cloneDetails(entry.details) }));
}

function matchingEntries(entries, filters) {
  const level = LEVEL_SET.has(filters.level) ? filters.level : null;
  const phase = PHASE_SET.has(filters.phase) ? filters.phase : null;
  return (entries || []).filter((entry) =>
    (!level || entry.level === level) && (!phase || entry.phase === phase)
  );
}

function normalizeEntry(input, sequence, date) {
  return {
    sequence,
    timestamp: date instanceof Date ? date.toISOString() : new Date(date).toISOString(),
    level: normalizeLevel(input?.level),
    phase: normalizePhase(input?.phase),
    message: String(input?.message || "").slice(0, LOG_DETAIL_LIMITS.text),
    ...(input?.details === undefined ? {} : { details: sanitizeLogDetails(input.details) }),
    ...(input?.progressKey ? { progressKey: String(input.progressKey) } : {})
  };
}

function cloneDetails(value) {
  return value && typeof value === "object" ? JSON.parse(JSON.stringify(value)) : value;
}

function normalizeLevel(value) {
  return LEVEL_SET.has(value) ? value : "info";
}

function normalizePhase(value) {
  return PHASE_SET.has(value) ? value : "graph";
}

function normalizeCapacity(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? Math.min(number, 5000) : 500;
}
