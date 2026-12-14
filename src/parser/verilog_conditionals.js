const MAX_CONDITIONAL_DEPTH = 256;

// Select branches before lexing. Disabled text must not contribute declarations,
// attributes or delimiters. Macro replacement and external includes are not evaluated.
export function selectVerilogBranches(source, diagnostics, limit) {
  if (!source.includes("`")) return source;
  const directive = /`(ifdef|ifndef|elsif|else|endif|define|undef|undefineall|include)(?![\w$])/y;
  const identifier = /[a-zA-Z_][\w$]*/y;
  const defined = new Set(), stack = [], parts = [];
  let pos = 0, line = 1, lineStart = 0, last = 0, active = true;
  let overflowDepth = 0, resumeActive = false;
  // Keep the original offsets without allocating one replacement per character.
  function maskThrough(end) {
    parts.push(source.slice(last, end).replace(/[^\r\n]+/g, run => " ".repeat(run.length)));
    last = end;
  }
  function advance() {
    if (source[pos++] === "\n") { line++; lineStart = pos; }
  }
  function warn(span, code, message) {
    if (!diagnostics || diagnostics.length >= limit) return;
    diagnostics.push({ code, message, severity: "warning", partial: true, span, ...span });
  }
  function skipBlockComment() {
    pos += 2;
    while (pos < source.length && !source.startsWith("*/", pos)) advance();
    if (pos < source.length) pos += 2;
  }
  function skipString() {
    pos++;
    while (pos < source.length) {
      if (source[pos] === '"') { pos++; break; }
      if (source[pos] === "\\" && pos + 1 < source.length) advance();
      advance();
    }
  }
  function skipLine() {
    while (pos < source.length && source[pos] !== "\n") pos++;
  }
  function skipEscapedName() {
    while (pos < source.length && !/\s/.test(source[pos])) pos++;
  }
  function skipDefinition() {
    while (pos < source.length) {
      if (source.startsWith("//", pos)) { skipLine(); return; }
      if (source.startsWith("/*", pos)) { skipBlockComment(); continue; }
      if (source[pos] === '"') { skipString(); continue; }
      if (source[pos] === "\\") { skipEscapedName(); continue; }
      if (source[pos] === "\n") {
        const previous = source[pos - 1] === "\r" ? pos - 2 : pos - 1;
        if (source[previous] !== "\\") return;
      }
      advance();
    }
  }
  function readName(span) {
    while (pos < source.length) {
      if (source.startsWith("/*", pos)) skipBlockComment();
      else if (source[pos] === " " || source[pos] === "\t") pos++;
      else break;
    }
    identifier.lastIndex = pos;
    const name = identifier.exec(source)?.[0];
    if (name) pos += name.length;
    else warn(span, "conditional-missing-name", "Expected a macro name");
    return name;
  }
  function select(kind, span) {
    if (kind === "define" || kind === "undef") {
      const name = readName(span);
      if (active && name) {
        if (kind === "define") defined.add(name);
        else defined.delete(name);
      }
      if (kind === "define") skipDefinition();
      return;
    }
    if (kind === "undefineall") {
      if (active) defined.clear();
      return;
    }
    if (kind === "include") {
      if (active) warn(span, "conditional-include-unsupported", "External includes are not read. Branch selection uses file-local definitions");
      while (source[pos] === " " || source[pos] === "\t") pos++;
      if (source[pos] === '"') skipString();
      return;
    }
    if (kind === "ifdef" || kind === "ifndef") {
      const name = readName(span);
      if (stack.length === MAX_CONDITIONAL_DEPTH) {
        // Skip the entire over-budget group, then resume at its matching endif.
        if (!overflowDepth) {
          warn(span, "conditional-depth-limit", "Conditional nesting limit exceeded");
          resumeActive = active;
          active = false;
        }
        overflowDepth++;
        return;
      }
      const taken = Boolean(name) && defined.has(name) === (kind === "ifdef");
      stack.push({ parent: active, taken, seenElse: false, span });
      active = active && taken;
      return;
    }
    const name = kind === "elsif" ? readName(span) : null;
    if (overflowDepth) {
      if (kind === "endif" && --overflowDepth === 0) active = resumeActive;
      return;
    }
    const frame = stack.at(-1);
    if (!frame || (frame.seenElse && kind !== "endif")) {
      warn(span, "conditional-unexpected-" + kind, "Unexpected conditional directive " + kind);
      if (frame) active = false;
    } else if (kind === "endif") {
      active = stack.pop().parent;
    } else {
      frame.seenElse = kind === "else";
      active = frame.parent && !frame.taken && (frame.seenElse || defined.has(name));
      frame.taken ||= active;
    }
  }

  while (pos < source.length) {
    if (source.startsWith("//", pos)) { skipLine(); continue; }
    if (source.startsWith("/*", pos)) { skipBlockComment(); continue; }
    if (source[pos] === '"') { skipString(); continue; }
    if (source[pos] === "\\") { skipEscapedName(); continue; }
    if (source[pos] !== "`") { advance(); continue; }
    directive.lastIndex = pos;
    const match = directive.exec(source);
    if (!match) { advance(); continue; }
    if (active) {
      parts.push(source.slice(last, pos));
      last = pos;
    }
    const span = { line, column: pos - lineStart + 1 };
    pos = directive.lastIndex;
    select(match[1], span);
    if (active) maskThrough(pos);
  }
  for (const { span } of stack) warn(span, "conditional-unterminated", "Missing endif for conditional directive");
  if (!parts.length) return source;
  if (active) parts.push(source.slice(last));
  else maskThrough(source.length);
  return parts.join("");
}
