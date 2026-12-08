import { isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createProcessLog } from "../../src/app/processLog.js";
import { errorMessage, readErrorField, sanitizeLogDetails } from "../../src/foundation/log_details.js";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const fieldLimit = 2000;
const summaryFields = [
  ["tests", "tests"],
  ["pass", "passed"],
  ["fail", "failed"],
  ["skipped", "skipped"],
  ["todo", "todo"],
  ["cancelled", "cancelled"]
];
const summaryDiagnostic = /^(?:tests|suites|pass|fail|skipped|todo|cancelled|duration_ms) \d+(?:\.\d+)?$/;

function boundedText(value) {
  const head = value.slice(0, fieldLimit);
  const escaped = head.replace(/[\x00-\x1f\x7f-\x9f]/g, (character) =>
    `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
  if (escaped.length <= fieldLimit && head.length === value.length) return escaped;
  return `${escaped.slice(0, fieldLimit)} [Truncated]`;
}

function displayFile(file) {
  if (!file) return "<unknown file>";
  const path = file.startsWith("file:") ? fileURLToPath(file) : file;
  return (isAbsolute(path) ? relative(repositoryRoot, path) : path).split(sep).join("/");
}

function firstRepositoryFrame(error) {
  const stack = readErrorField(error, "stack");
  if (typeof stack !== "string") return null;
  for (const [, frame] of stack.matchAll(/^\s+at ([^\r\n]+)$/gm)) {
    const location = frame.match(/(?:\(|^)((?:file:\/\/\/|[a-z]:[\\/]|\/).+):(\d+):(\d+)\)?$/i);
    if (!location) continue;
    const file = displayFile(location[1]);
    if (file !== ".." && !file.startsWith("../") && !isAbsolute(file)) {
      return `${file}:${location[2]}:${location[3]}`;
    }
  }
  return null;
}

function failureCause(wrapper) {
  const cause = readErrorField(wrapper, "cause");
  return cause === undefined ? wrapper : cause;
}

function formatFailure(data, parents) {
  const wrapper = data.details.error;
  const error = failureCause(wrapper);
  const name = [...parents.slice(0, data.nesting), data.name].join(" > ");
  const file = displayFile(data.file);
  const position = data.line ? `:${data.line}:${data.column ?? 1}` : "";
  const kind = readErrorField(error, "name") ?? "Thrown value";
  const code = readErrorField(error, "code");
  const message = errorMessage(error);
  const isGeneratedAssertion = kind === "AssertionError" && readErrorField(error, "generatedMessage");
  const description = isGeneratedAssertion ? message.split("\n", 1)[0] : message;
  const lines = [
    `FAIL ${boundedText(file)}${position} ${boundedText(name)}`,
    `  ${boundedText(code ? `${kind} [${code}]` : kind)}: ${boundedText(description)}`
  ];
  for (const field of ["actual", "expected"]) {
    if (error != null && Object.hasOwn(error, field)) {
      const value = sanitizeLogDetails(readErrorField(error, field));
      lines.push(`  ${field}: ${boundedText(JSON.stringify(value))}`);
    }
  }
  const frame = firstRepositoryFrame(error);
  if (frame) lines.push(`  at ${boundedText(frame)}`);
  return `${lines.join("\n")}\n`;
}

function fallbackFailure(data) {
  const wrapper = readErrorField(readErrorField(data, "details"), "error");
  const error = failureCause(wrapper);
  let file = "<unknown file>";
  try {
    file = displayFile(readErrorField(data, "file"));
  } catch { /* An unreadable location must not hide the failure. */ }
  const name = readErrorField(data, "name");
  return `FAIL ${boundedText(file)} `
    + `${boundedText(typeof name === "string" ? name : "<unknown test>")}: ${boundedText(errorMessage(error))}\n`;
}

function formatSummary(summary) {
  const counts = summaryFields.map(([label, field]) => `${label} ${summary.counts[field]}`);
  counts.push(`duration_ms ${summary.duration_ms.toFixed(3)}`);
  return `${counts.join(" | ")}\n`;
}

export default async function* brief(events) {
  const parents = [];
  const fileDurations = process.env.BRIEF_SLOWEST === "5" ? new Map() : null;
  let summary = null;
  let diagnosticReported = false;

  function reporterFailure(error, eventType, data) {
    process.exitCode ||= 1;
    if (diagnosticReported) return "";
    diagnosticReported = true;
    const operation = "test.report";
    const code = "test.reporter-failed";
    const entry = {
      level: "error",
      phase: "runtime",
      message: "Brief test reporter failed",
      details: {
        operation,
        code,
        eventType,
        fileName: readErrorField(data, "file"),
        line: readErrorField(data, "line"),
        column: readErrorField(data, "column"),
        error
      }
    };
    try {
      const log = createProcessLog({ capacity: 1 });
      log.append(entry);
      return `${log.toJsonLines()}\n`;
    } catch {
      return `${JSON.stringify({ ...entry, details: { operation, code, error: errorMessage(error) } })}\n`;
    }
  }

  try {
    for await (const { type, data } of events) {
      let showFailure = type === "test:fail";
      try {
        if (type === "test:start") {
          parents.length = data.nesting;
          parents.push(data.name);
        }
        if (showFailure) {
          showFailure = !data.todo && data.details.error?.failureType !== "subtestsFailed";
          if (showFailure) {
            yield formatFailure(data, parents);
            showFailure = false;
          }
        }
        if (fileDurations && (type === "test:pass" || type === "test:fail") && data.nesting === 0 && data.file) {
          const duration = fileDurations.get(data.file) ?? 0;
          fileDurations.set(data.file, duration + data.details.duration_ms);
        }
        if (type === "test:diagnostic") {
          const entryLocation = data.file === process.argv[1] && data.line === 1 && data.column === 1;
          const aggregate = data.nesting === 0 && (data.file === undefined || entryLocation);
          if (!aggregate || !summaryDiagnostic.test(data.message)) yield `# ${boundedText(data.message)}\n`;
        }
        // The final summary is the aggregate. A directly executed entry module includes its path.
        if (type === "test:summary") summary = data;
      } catch (error) {
        if (showFailure) yield fallbackFailure(data);
        const diagnostic = reporterFailure(error, type, data);
        if (diagnostic) yield diagnostic;
      }
    }
    if (!summary) throw new Error("The Node test runner did not provide a root summary");
    if (fileDurations?.size) {
      yield "Slowest files (sum of top-level test durations):\n";
      for (const [file, duration] of [...fileDurations].sort((a, b) => b[1] - a[1]).slice(0, 5)) {
        yield `  ${duration.toFixed(3)} ms ${boundedText(displayFile(file))}\n`;
      }
    }
    yield formatSummary(summary);
  } catch (error) {
    const diagnostic = reporterFailure(error, "test.stream");
    if (diagnostic) yield diagnostic;
  }
}
