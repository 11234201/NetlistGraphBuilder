function syntax(message, column) {
  return Object.assign(new SyntaxError(message), { column });
}

// The first unquoted comma selects CSV; otherwise a tab selects TSV.
// Quoted field contents never choose the separator for the surrounding table.
export function detectFieldSeparator(line) {
  let quoted = false, tab = false;
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    if (character === '"') {
      if (quoted && line[index + 1] === '"') index++;
      else quoted = !quoted;
    } else if (!quoted && character === ",") return ",";
    else if (!quoted && character === "\t") tab = true;
  }
  return tab ? "\t" : null;
}

// Select one separator for the entire table. Keep genuine TSV fields intact,
// including unquoted spaces, unless a mixed-whitespace header exposes the
// requested first/required columns that TSV cannot separate.
export function splitDelimitedHeader(line, { firstColumn, requiredColumns = [], maxFields = Infinity } = {}) {
  const separator = detectFieldSeparator(line);
  const hasRequired = columns => requiredColumns.every(name => columns.some(field => field.value === name));
  let fields;
  try { fields = splitDelimitedFields(line, { separator, maxFields }); }
  catch (error) {
    if (separator !== "\t" || !firstColumn || !(error instanceof SyntaxError)) throw error;
    let alternative;
    try { alternative = splitDelimitedFields(line, { separator: null, maxFields }); }
    catch (fallbackError) { throw fallbackError instanceof RangeError ? fallbackError : error; }
    if (alternative[0]?.value !== firstColumn || !hasRequired(alternative)) throw error;
    return { separator: null, fields: alternative };
  }
  const result = { separator, fields };
  if (separator !== "\t" || !firstColumn) return result;
  if (fields[0]?.value === firstColumn && hasRequired(fields)) return result;
  const whitespaceFields = splitDelimitedFields(line, { separator: null, maxFields });
  if (whitespaceFields[0]?.value === firstColumn &&
      (fields[0]?.value !== firstColumn || hasRequired(whitespaceFields))) {
    return { separator: null, fields: whitespaceFields };
  }
  return result;
}

// Header detection only: numeric report rows can include explicit missing
// values. Actual column semantics and numeric validation remain with callers.
export function areNumericOrMissingFields(fields, { start = 0, end = fields.length } = {}) {
  const missing = /^(?:-|na|n\/a|null|\*|none|unconstrained|inf|-inf)?$/i;
  const number = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
  return fields.slice(start, end).every(field => number.test(field.value.trim()) || missing.test(field.value.trim()));
}

// Use value for matching and validation, text for copying the original cell.
// Only unquoted CSV/TSV cells can have padding that is part of their text.
export function splitDelimitedFields(line, { separator = detectFieldSeparator(line), maxFields = Infinity } = {}) {
  const fields = [];
  let offset = 0;
  // Legacy report headings allow commas and whitespace in the same row.
  const whitespace = (character) => character === " " || character === "\t" ||
    (separator === "mixed" && character === ",");
  function push(value, column, text = value) {
    if (fields.length >= maxFields)
      throw Object.assign(new RangeError("Table field count exceeds its limit"), { column });
    fields.push({ value, column, text });
  }
  function quotedValue() {
    const start = offset++;
    const parts = [];
    let segment = offset;
    while (offset < line.length) {
      if (line[offset] !== '"') { offset++; continue; }
      parts.push(line.slice(segment, offset));
      if (line[offset + 1] === '"') {
        parts.push('"'); offset += 2; segment = offset;
      } else {
        offset++;
        return parts.join("");
      }
    }
    throw syntax("Unterminated quoted field; multiline fields are not supported", start + 1);
  }
  if (separator === null || separator === "mixed") {
    while (offset < line.length) {
      while (whitespace(line[offset])) offset++;
      if (offset >= line.length) break;
      const start = offset;
      let value;
      if (line[offset] === '"') value = quotedValue();
      else {
        while (offset < line.length && !whitespace(line[offset])) {
          if (line[offset] === '"') throw syntax("A quote must start a quoted field", offset + 1);
          offset++;
        }
        value = line.slice(start, offset);
      }
      if (offset < line.length && !whitespace(line[offset]))
        throw syntax("Expected whitespace after the quoted field", offset + 1);
      push(value, start + 1);
    }
    return fields;
  }
  for (;;) {
    const cellStart = offset;
    while (line[offset] !== separator && whitespace(line[offset])) offset++;
    const start = offset;
    if (line[offset] === '"') {
      const value = quotedValue();
      // Spaces outside a quoted CSV/TSV value are formatting, not cell text.
      while (offset < line.length && line[offset] !== separator && whitespace(line[offset])) offset++;
      if (offset < line.length && line[offset] !== separator)
        throw syntax("Expected a separator after the quoted field", offset + 1);
      push(value, start + 1);
    } else {
      while (offset < line.length && line[offset] !== separator) {
        if (line[offset] === '"') throw syntax("A quote must start a quoted field", offset + 1);
        offset++;
      }
      let end = offset;
      while (end > start && whitespace(line[end - 1])) end--;
      const text = line.slice(cellStart, offset);
      const value = start === cellStart && end === offset ? text : line.slice(start, end);
      push(value, (value ? start : cellStart) + 1, text);
    }
    if (offset >= line.length) return fields;
    offset++;
  }
}
