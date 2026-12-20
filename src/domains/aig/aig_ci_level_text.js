import { areNumericOrMissingFields, splitDelimitedFields, splitDelimitedHeader } from "../../foundation/delimited_fields.js";
import { AIG_IMPORT_LIMITS, aigError } from "./aig_diagnostics.js";

function* contentLines(text) {
  let offset = 0, line = 0;
  while (offset < text.length) {
    const newline = text.indexOf("\n", offset);
    const end = newline < 0 ? text.length : newline;
    let raw = text.slice(offset, end);
    offset = end + 1;
    line++;
    if (raw.endsWith("\r")) raw = raw.slice(0, -1);
    if (line === 1 && raw.startsWith("\uFEFF")) raw = raw.slice(1);
    if (!raw.trim() || raw.trimStart().startsWith("#")) continue;
    yield { raw, line };
  }
}

function firstLine(text) {
  if (typeof text !== "string" || text.length > AIG_IMPORT_LIMITS.sourceCharacters) return null;
  return contentLines(text).next().value || null;
}

// Explicit Level imports must also route incomplete CI schemas to the CI
// parser. Keep existing two-column PI names such as `ci 3` compatible.
export function isAigCiLevelText(text) {
  const first = firstLine(text);
  if (!first) return false;
  // Ordinary Level rows have no CI header. In particular, avoid allocating
  // a column object for every delimiter before the five-field reader runs.
  const possibleCi = /^\s*"?ci(?:"|[\s,]|$)/.test(first.raw) || /\bnewCiLv\b/.test(first.raw);
  if (!possibleCi) return false;
  try {
    const { fields } = splitDelimitedHeader(first.raw,
      { firstColumn: "ci", requiredColumns: ["newCiLv"], maxFields: AIG_IMPORT_LIMITS.tokens });
    if (fields.some(({ value }, index) => index > 0 && value === "newCiLv")) return true;
    const dataRow = fields.length >= 2 && fields.length <= 8 && areNumericOrMissingFields(fields, { start: 1, end: 6 });
    if (dataRow) return false;
    if (fields.some(({ value }) => value === "newCiLv")) return true;
    return fields[0]?.value === "ci";
  } catch {
    return true;
  }
}

function readFields(raw, file, line, options, header = false) {
  try { return header ? splitDelimitedHeader(raw, options) : splitDelimitedFields(raw, options); }
  catch (cause) {
    const error = aigError(cause.message, file, { line, column: cause.column },
      cause instanceof RangeError ? "aig.level-limit" : "aig.level-row");
    error.cause = cause;
    throw error;
  }
}

export function* readAigCiLevelRows(file) {
  const { text } = file;
  if (typeof text !== "string" || text.length > AIG_IMPORT_LIMITS.sourceCharacters)
    throw aigError("CI Level input must be text within the AIG source size limit", file, {}, "aig.level-limit");
  let header, separator, levelIndex, records = 0, fieldCount = 0, lastLine = 1;
  for (const { raw, line } of contentLines(text)) {
    lastLine = line;
    const options = { separator, maxFields: AIG_IMPORT_LIMITS.tokens - fieldCount,
      firstColumn: "ci", requiredColumns: ["newCiLv"] };
    const parsed = readFields(raw, file, line, options, !header);
    const fields = header ? parsed : parsed.fields;
    if (!header) separator = parsed.separator;
    fieldCount += fields.length;
    if (!header) {
      header = fields.map(({ value }) => value);
      const seen = new Set();
      for (const [index, name] of header.entries()) {
        if (!name.trim() || seen.has(name)) throw aigError(`Empty or repeated CI Level column '${name.slice(0, 100)}'`,
          file, { line, column: fields[index].column }, "aig.level-header");
        seen.add(name);
      }
      if (header[0] !== "ci" || !seen.has("newCiLv"))
        throw aigError("CI Level header requires ci as its first column and exactly one newCiLv column",
          file, { line, column: fields[0]?.column || 1 }, "aig.level-header");
      levelIndex = header.indexOf("newCiLv");
      continue;
    }
    if (fields.length !== header.length)
      throw aigError(`Expected ${header.length} CI Level fields, found ${fields.length}`,
        file, { line, column: fields[0]?.column || 1 }, "aig.level-row");
    const ci = fields[0].value;
    if (!ci) throw aigError("Expected a complete source CI name", file, { line, column: fields[0].column }, "aig.level-row");
    const level = fields[levelIndex];
    const newCiLv = Number(level.value);
    if (!/^[+]?\d+$/.test(level.value) || !Number.isSafeInteger(newCiLv))
      throw aigError("Expected a nonnegative exact decimal integer for newCiLv", file,
        { line, column: level.column, id: ci.slice(0, 150) }, "aig.level-value");
    records++;
    if (records > AIG_IMPORT_LIMITS.objects)
      throw aigError("CI Level row count exceeds the AIG object limit", file, { line }, "aig.level-limit");
    yield { ci, newCiLv, line, column: fields[0].column, levelColumn: level.column,
      fields: header.map((name, index) => ({ name, value: fields[index].value })) };
  }
  if (!records) throw aigError("CI Level file contains no data rows", file, { line: lastLine, column: 1 }, "aig.level-row");
}
