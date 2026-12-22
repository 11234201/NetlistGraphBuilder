import { createReadStream, existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";

// The run stream includes warnings and errors. *.error.jsonl is a duplicate
// projection. Read rotated segments once, including failures during cleanup.
function* terminalLogs(root) {
  if (!existsSync(root)) return;
  for (const entry of readdirSync(root, {withFileTypes:true})) {
    const file = join(root,entry.name);
    if (entry.isDirectory()) yield* terminalLogs(file);
    else if (entry.isFile() && /\.run\.jsonl(?:\.1)?$/.test(entry.name)) yield file;
  }
}

async function* lines(file) {
  const input = createReadStream(file, {encoding:"utf8"});
  try {
    for await (const line of createInterface({input, crlfDelay:Infinity})) {
      if (line.trim()) yield line;
    }
  } finally { input.destroy(); }
}

function parse(line, file) {
  try { return JSON.parse(line); }
  catch {
    // SyntaxErrors may include raw input. Never propagate the line itself.
    throw Object.assign(new Error("Malformed diagnostic in " + basename(file)), {code:"release.invalid-diagnostic"});
  }
}

function hostScope(id, file, path) {
  const [dir, host] = file.slice(path.length + 1).split(/[\\/]/);
  if (id === "server_file_ir") return host + "-" + dir;
  if (id === "yosys_workflow_regressions" || id === "yosys_adapter") return dir.replace(/-[\w-]{6}$/, "");
  if (id === "selection_events_tcl_e2e" || id === "yosys_qa_helpers_e2e") return dir;
  if (id === "selection_browser") return /^selection-(node|python|native)-/.exec(dir)?.[1] || "unknown";
  if (id === "selection_events" || id === "remote_protocol") return dir.replace(/^logs-/, "");
  return "launcher";
}

export async function collectDiagnostics(id, path) {
  const observations = {};
  function add(source, scope, level, code) {
    if (!["console","backend","process"].includes(source) || !["info","warning","error"].includes(level) ||
        typeof scope !== "string" || !/^[\w.-]+(?:\/[\w.-]+)?$/.test(scope) || scope.length > 100 ||
        typeof code !== "string" || !/^[\w.-]{1,96}$/.test(code)) {
      throw Object.assign(new Error("Invalid diagnostic classification"), {code:"release.invalid-diagnostic"});
    }
    const key = [source,scope,level,code].join("/");
    if (!Object.hasOwn(observations,key) && Object.keys(observations).length >= 256)
      throw Object.assign(new Error("Diagnostic category limit exceeded"), {code:"release.diagnostic-limit"});
    observations[key] = (observations[key] || 0) + 1;
  }
  function backend(scope, row) {
    if (["info","debug"].includes(row?.level)) return;
    const code = row?.event === "http.response" ? "http." + row.details?.status :
      row?.details?.code || row?.event || "unclassified";
    add("backend", scope, row?.level, code);
  }
  const audit = path + ".diagnostics.jsonl";
  if (existsSync(audit)) {
    for await (const line of lines(audit)) {
      const row = parse(line,audit);
      add(row.source,row.scope,row.level,row.code);
    }
  }
  const terminals = new Set();
  for (const file of terminalLogs(path)) {
    const scope = hostScope(id,file,path);
    for await (const line of lines(file)) {
      const row = parse(line,file);
      backend(scope,row);
      terminals.add(scope);
    }
  }
  for (const scope of terminals) add("backend",scope,"info","terminal");
  // Include non-GUI suites (unittest, CTest, host protocol) and unstructured
  // runner warnings. Evidence objects printed by tests are not log records.
  let seen = false;
  const log = path + ".log";
  for await (const line of lines(log)) {
    seen = true;
    if (/^\s*\{.*\}\s*$/.test(line)) {
      const row = parse(line,log);
      if (row.level) backend("runner",row);
    } else if (/^\s*(?:#\s*|\d+:\s*)?(?:ngb\.|cmake |\(node:\d+\)\s*(?:\[\w+\]\s*)?)?(?:warn|\w*warning|error)\b/i.test(line) ||
               /:\d+(?::\d+)?:\s*(?:\w*Warning|error):/i.test(line)) {
      add("backend","runner",/warn/i.test(line) ? "warning" : "error","unstructured");
    }
  }
  if (seen) add("backend","runner","info","checked");
  return observations;
}
