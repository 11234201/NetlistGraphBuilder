import { createLibertyLexer, LIBERTY_LIMITS } from "./liberty_lexer.js";
import { createLibertyStatements } from "./liberty_statements.js";

/** Structural reader. The iterator exposes bounded scheduling points, no DOM or inference. */
export function* parseLibertySteps(text, { name = "library.lib" } = {}) {
  const root = { type: "root", groups: [], attributes: Object.create(null) };
  const stack = [root];
  let lastYield = 0, cells = 0, pins = 0;
  const lexer = createLibertyLexer(text, name, () => syntax.lineBreak());
  const syntax = createLibertyStatements({
    fail: lexer.fail,
    openGroup(statement, position) {
      const parent = stack.at(-1);
      if (!parent || !statement.group) { stack.push(null); return; }
      const type = statement.name;
      if (type === "cell") {
        if (++cells > LIBERTY_LIMITS.maxCells) lexer.fail("maxCells exceeded", position);
        pins = 0;
      }
      if ((type === "pin" || type === "pg_pin") && ++pins > LIBERTY_LIMITS.maxPinsPerCell)
        lexer.fail("maxPinsPerCell exceeded", position);
      const node = { type, args: statement.args || [], attributes: Object.create(null), groups: [],
        span: { start: statement.start, end: null } };
      parent.groups.push(node);
      stack.push(node);
    },
    closeGroup(end) {
      const node = stack.pop();
      if (node) node.span.end = end;
    },
    attribute(statement) {
      const parent = stack.at(-1);
      if (!parent || !statement.recognized) return;
      if (Object.hasOwn(parent.attributes, statement.name))
        lexer.fail(`Duplicate attribute ${statement.name}`, statement.start);
      parent.attributes[statement.name] = (statement.values || []).join(" ");
    },
    value(statement, kind, spelling) {
      if (statement.group) {
        if ((statement.depth === 1 && kind === ",") || statement.closed) {
          if (!statement.closed || statement.argument?.length)
            (statement.args ??= []).push((statement.argument || []).join(" "));
          statement.argument = null;
        } else (statement.argument ??= []).push(spelling);
        return;
      }
      if (statement.mode === "(" && (kind === "(" || kind === ")" || kind === ",")) return;
      (statement.values ??= []).push(spelling);
    }
  });

  for (;;) {
    const token = lexer.next();
    if (token.kind === "pause" || lexer.offset - lastYield >= LIBERTY_LIMITS.sliceCharacters) {
      lastYield = lexer.offset;
      yield { offset: lexer.offset, total: text.length };
      if (token.kind === "pause") continue;
    }
    if (token.kind === "eof") {
      syntax.finish(token.start);
      if (!root.groups.length) lexer.fail("No library group found", token.start);
      return { libraries: root.groups, sourceName: name, sizeBytes: lexer.sizeBytes };
    }
    syntax.token(token.kind, token.value, token.start, token.end);
    const statement = syntax.statement;
    if (statement?.keep && lexer.offset - statement.start.offset > LIBERTY_LIMITS.maxToken)
      lexer.fail("maxToken statement exceeded", statement.start);
  }
}

export function parseLiberty(text, options) {
  const steps = parseLibertySteps(text, options);
  let result;
  do { result = steps.next(); } while (!result.done);
  return result.value;
}
