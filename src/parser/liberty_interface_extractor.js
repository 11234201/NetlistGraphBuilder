import { LIBERTY_LIMITS } from "../contracts/liberty.js";
import { createLibertyStatements } from "./liberty_statements.js";

/** Incremental projection. Keep the raw spelling of interface statements, but
 * send only punctuation and token kinds for discarded timing/power tables. */
export function createLibertyInterfaceExtractor({ name = "library.lib", maxStatement = LIBERTY_LIMITS.maxToken,
  maxDepth = LIBERTY_LIMITS.maxDepth } = {}) {
  let line = 1, column = 1, emitted = [], text = "", leadingSpaces = 0;
  let word = false, identifier = null, brackets = 0;
  let quoted = false, escaped = false, comment = null, star = false, slash = false, continuation = null;
  const quotedBoundary = /["\\\n]/g;
  const fail = message => {
    throw Object.assign(new Error(`${name}:${line}:${column}: ${message}`), {
      code: "liberty.interface-extraction-failed", line, column
    });
  };
  const syntax = createLibertyStatements({
    fail, maxDepth,
    openGroup() { emit("{"); },
    closeGroup() { emitted.push("}\n"); },
    attribute() { emit(";"); }
  });
  function emit(delimiter) {
    // Preserve the historical separator for comments preceding a statement,
    // without charging that whitespace to its retained token budget.
    emitted.push(" ".repeat(leadingSpaces) + text + delimiter + "\n");
  }
  function append(value) {
    if (text === null) return;
    text += value;
    if (text.length > maxStatement) fail("maxStatement exceeded in retained interface");
  }
  function endWord() {
    if (identifier !== null) {
      syntax.token("word", identifier);
      text = syntax.statement.keep ? identifier : null;
    }
    word = false;
    identifier = null;
    brackets = 0;
  }
  function normal(character) {
    const space = /\s/.test(character);
    if (!space && !"(){};,=".includes(character) && (character !== ":" || brackets > 0)) {
      if (!word) {
        word = true;
        if (syntax.expectsName) identifier = "";
        else syntax.token("word");
      }
      if (character === "[") brackets++;
      if (character === "]" && brackets) brackets--;
      if (identifier !== null) {
        identifier += character;
        if (identifier.length > maxStatement) fail("maxStatement exceeded in retained interface");
      } else append(character);
      return;
    }
    if (word) endWord();
    if (space) {
      if (character === "\n") syntax.lineBreak();
      if (syntax.statement) append(character);
      return;
    }
    syntax.token(character);
    if (character === ";" || character === "{" || character === "}") { text = ""; leadingSpaces = 0; }
    else append(character);
  }
  function character(value) {
    if (comment === "line") {
      if (value === "\n") { comment = null; normal(value); }
      return;
    }
    if (comment === "block") {
      if (star && value === "/") { comment = null; star = false; }
      else star = value === "*";
      return;
    }
    if (quoted) {
      append(value);
      if (escaped) escaped = false;
      else if (value === "\\") escaped = true;
      else if (value === '"') quoted = false;
      return;
    }
    if (continuation === "\r") {
      continuation = null;
      if (value === "\n") {
        if (syntax.statement && !syntax.statement.closed) append(value);
        return;
      }
    } else if (continuation === "\\") {
      continuation = value === "\r" ? "\r" : null;
      if (value === "\n" || value === "\r") {
        if (word) endWord();
        // A continuation separates tokens without terminating a statement.
        if (syntax.statement && !syntax.statement.closed) append(value === "\r" ? "\\\r" : "\\\n");
        return;
      }
      normal("\\");
    }
    if (slash) {
      slash = false;
      if (value === "/" || value === "*") {
        if (word) endWord();
        comment = value === "/" ? "line" : "block";
        if (syntax.statement) append(" ");
        else if (leadingSpaces < maxStatement) leadingSpaces++;
        return;
      }
      normal("/");
    }
    if (value === "/") { slash = true; return; }
    if (value === "\\") { continuation = value; return; }
    if (value === '"') {
      if (word) endWord();
      syntax.token("string");
      quoted = true;
      append(value);
      return;
    }
    normal(value);
  }
  return {
    feed(chunk) {
      emitted = [];
      // Count UTF-16 code units like the text lexer, even across a split surrogate pair.
      for (let i = 0; i < chunk.length; i++) {
        // Discarded timing and power tables can contain gigabytes of quoted
        // numbers. Only an escape, quote or newline can change the state here.
        if (quoted && !escaped && text === null) {
          quotedBoundary.lastIndex = i;
          const match = quotedBoundary.exec(chunk);
          const end = match ? match.index : chunk.length;
          column += end - i;
          if (!match) break;
          i = end;
        }
        const value = chunk[i];
        character(value);
        if (value === "\n") { line++; column = 1; } else column++;
      }
      return emitted;
    },
    finish() {
      if (slash) normal("/");
      if (continuation === "\\") normal("\\");
      if (quoted || comment === "block") fail("Unterminated string or comment");
      if (word) endWord();
      syntax.finish();
    }
  };
}
