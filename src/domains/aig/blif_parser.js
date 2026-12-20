import { AIG_IMPORT_LIMITS, requireAig } from "./aig_diagnostics.js";

// Preserve declarations and cover rows; no Boolean inference in this parser.
export function parseBlifSource(text, options = {}) {
  const source = { format: "blif", name: options.name };
  requireAig(typeof text === "string", "BLIF source must be text", source);
  requireAig(text.length <= AIG_IMPORT_LIMITS.sourceCharacters, "BLIF source exceeds the 16 MiB import limit", source);
  const declarations = [];
  const mappingCandidates = [];
  let pending = null;
  let previousRow = null;
  let current = null;
  let offset = 0, line = 0, ports = 0;
  while (offset < text.length) {
    const newline = text.indexOf("\n", offset);
    const end = newline < 0 ? text.length : newline;
    const raw = text.slice(offset, end);
    offset = end + 1;
    line++;
    if (raw.trimStart().startsWith("#")) {
      const match = /^\s*#\s*([^#\s]+)\s+([^\s]+)\s*$/.exec(raw);
      if (match) {
        const location = { line, column: raw.indexOf("#") + 1 };
        requireAig(mappingCandidates.length < AIG_IMPORT_LIMITS.objects, "BLIF name mapping count exceeds the import limit",
          source, location, "blif.mapping-limit");
        mappingCandidates.push({ signalId: match[1], name: match[2], ...location });
      }
      continue;
    }
    const comment = raw.indexOf("#");
    const part = (comment < 0 ? raw : raw.slice(0, comment)).trimEnd();
    const continued = part.endsWith("\\");
    // Store a run only for adjacent identical physical cover rows. Line and
    // column for every occurrence remain exact, even across CRLF input.
    if (!pending && !continued && previousRow?.text === part && previousRow.end + 1 === line) {
      previousRow.end = line;
      previousRow.row.repeat = line - previousRow.row.line + 1;
      continue;
    }
    previousRow = null;
    const statement = pending || { fields: [], positions: [] };
    for (const token of (continued ? part.slice(0, -1) : part).matchAll(/\S+/g)) {
      // A short repeated token can fit millions of times in the text limit.
      // Bound the retained fields before allocating their source positions.
      const directive = statement.fields[0];
      if (directive === ".inputs" || directive === ".outputs") ports++;
      if (ports > AIG_IMPORT_LIMITS.objects || statement.fields.length > AIG_IMPORT_LIMITS.objects)
        requireAig(false, `BLIF object count exceeds the ${AIG_IMPORT_LIMITS.objects}-object import limit`,
          source, statement.positions[0], "blif.object-limit");
      statement.fields.push(token[0]);
      statement.positions.push({ line, column: token.index + 1 });
    }
    if (continued) { pending = statement; continue; }
    pending = null;
    const { fields, positions } = statement;
    if (!fields.length) continue;
    const location = positions[0];
    if (fields[0].startsWith(".")) {
      current = { directive: fields[0], arguments: fields.slice(1), argumentPositions: positions.slice(1), rows: [], ...location };
      declarations.push(current);
      requireAig(declarations.length <= AIG_IMPORT_LIMITS.objects, "BLIF declaration count exceeds the import limit", source, location);
    } else {
      requireAig(current?.directive === ".names", "BLIF cover must follow .names", source, location);
      const row = { fields, ...location };
      current.rows.push(row);
      if (location.line === line) previousRow = { row, text: part, end: line };
    }
  }
  requireAig(!pending, "Unfinished BLIF continuation", source, pending?.positions[0] || { line });
  return { format: "blif", declarations, mappingCandidates };
}

// Source readers can recover each original row without expanding the AST.
// Validation needs only the first occurrence of an identical contiguous run.
export function* blifCoverRows(declaration) {
  for (const row of declaration.rows) {
    if (!row.repeat) yield row;
    else for (let i = 0; i < row.repeat; i++) yield { fields: row.fields, column: row.column, line: row.line + i };
  }
}
