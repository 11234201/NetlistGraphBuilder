import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const steps = new WeakMap();
const audit = process.env.NGB_RELEASE_AUDIT;
let rows = 0;

// Retain only bounded classifications. Browser messages, URLs, credentials,
// request bodies and exception text must never enter the portable report.
function record(source, scope, level, code) {
  if (!audit || rows > 1024) return;
  if (++rows > 1024) {
    // Fail the check without throwing from a browser or stream callback.
    level = "error";
    code = "release.diagnostic-limit";
  }
  const tag = typeof code === "string" && /^[\w.-]{1,96}$/.test(code) ? code : "unclassified";
  try {
    appendFileSync(audit, JSON.stringify({source, scope, level, code:tag}) + "\n");
  } catch {
    // Preserve the triggering exception and fail closed even if this would
    // have been the last event and all other expected counts already matched.
    rows = 1025;
    process.exitCode = 1;
    process.stderr.write('{"level":"error","event":"release.audit-write-failed"}\n');
  }
}

export function diagnosticStep(target, step) {
  if (step) steps.set(target, step);
  else steps.delete(target);
}

function scopeOf(target, name) {
  return steps.has(target) ? name + "/" + steps.get(target) : name;
}

// The RPC reply and stderr are independent streams. Wait for complete JSONL
// records, returning every match so the caller can reject excess diagnostics.
export function readAdapterRequestFailures(stderr, expectedCount) {
  if (!stderr.endsWith("\n")) return null;
  const failures = [];
  for (const line of stderr.trimEnd().split("\n")) {
    let row;
    try { row = JSON.parse(line); }
    catch {
      // JSON.parse error messages can include fragments of the private input.
      throw Object.assign(new Error("Malformed Yosys adapter diagnostic"), { code: "malformed-json" });
    }
    if (row.details?.operation === "provider.request") failures.push(row);
  }
  return failures.length >= expectedCount ? failures : null;
}

// Install before newPage() so immediate navigations, reloads and parallel
// tabs cannot outrun the Process Log observer.
export async function observeContext(context, name) {
  if (!audit) return;
  await context.exposeFunction("__ngbObserveLog", ({level, code}) => record("process", name, level, code));
  await context.addInitScript(() => {
    window.addEventListener("ngb:process-log", ({detail}) => void window.__ngbObserveLog(detail));
  });
  context.on("page", page => void observePage(page, name, {standalone:true}));
}

export async function observePage(page, name, { standalone = false } = {}) {
  if (!audit) return;
  const scope = () => scopeOf(page, name);
  page.on("console", msg => {
    const level = msg.type();
    if (level !== "warning" && level !== "error") return;
    const failure = /^Failed to load resource: the server responded with a status of (\d{3})\b/.exec(msg.text());
    const endpoint = msg.location().url?.split(/[?#]/)[0].endsWith("/__ngb/workbench");
    const code = failure && endpoint ? "workbench.http-" + failure[1] : "console." + level;
    record("console", scope(), level, code);
  });
  page.on("pageerror", () => record("console", scope(), "error", "pageerror"));
  page.on("crash", () => record("console", scope(), "error", "crash"));
  page.on("close", () => record("console", name, "info", "closed"));
  record("console", name, "info", "attached");
  if (standalone) return;
  await page.exposeFunction("__ngbObserveLog", ({ level, code }) => {
    record("process", level === "info" ? name : scope(), level, code);
  });
  await page.addInitScript(() => {
    window.addEventListener("ngb:process-log", ({detail}) => void window.__ngbObserveLog(detail));
  });
}

// Launchers persist a canonical *.run.jsonl. Their stderr mirrors and error
// files are not independent diagnostics. Tcl and the adapter use stderr only.
export function observeBackend(child, name) {
  if (!audit) return;
  record("backend", name, "info", "attached");
  const reader = createInterface({input:child.stderr});
  reader.on("line", line => {
    const scope = scopeOf(child, name);
    line = line.trimStart();
    if (line.startsWith("{")) {
      let row;
      try { row = JSON.parse(line); }
      catch { record("backend", scope, "error", "malformed-json"); return; }
      if (!["warning", "error"].includes(row.level)) return;
      if (!["node", "python", "native", "bash"].includes(row.runtime) || row.event === "log.write_failed") {
        record("backend", scope, row.level, row.details?.code ?? row.event);
      }
    } else {
      const tcl = /^ngb\.(warning|error)\b.*?\bcode ([\w.-]+)/.exec(line);
      if (tcl) record("backend", scope, tcl[1], tcl[2]);
      else if (/^(?:ngb\.)?(?:warn(?:ing)?|error)\b/i.test(line) || /\b(?:warn(?:ing)?|error)\s*:/i.test(line)) {
        record("backend", scope, /warn/i.test(line) ? "warning" : "error", "unstructured");
      }
    }
  });
  reader.on("close", () => record("backend", name, "info", "closed"));
}
