// Pure procedural syntax. Hardware classification, completeness and driver
// analysis belong to netlist/always_graph.js, never to this reader.
const MAXIMUM_DEPTH = 64;
const MAXIMUM_STATEMENTS = 10000;
const MAXIMUM_BLOCK_TOKENS = 100000;
const MAXIMUM_DIAGNOSTICS = 200;
const groupEnds = new Map([["begin", "end"], ["case", "endcase"], ["casez", "endcase"],
  ["casex", "endcase"], ["fork", "join"], ["task", "endtask"], ["function", "endfunction"],
  ["generate", "endgenerate"]]);
const boundaryWords = new Set(["endmodule", "module"]);
const blockLabelKeywords = new Set([...groupEnds.keys(), ...groupEnds.values(), ...boundaryWords,
  "if", "else", "for", "while", "repeat", "forever", "wait", "initial", "always", "always_ff",
  "always_comb", "always_latch", "input", "output", "inout", "wire", "reg", "logic", "assign",
  "parameter", "localparam", "join_any", "join_none"]);

function value(token) { return token?.escaped || token?.kind === "string" ? null : token?.value; }
function span(first, last = first) {
  const lines = String(last?.raw || "").split("\n");
  return { line: first?.line, column: first?.column,
    endLine: (last?.line || first?.line) + lines.length - 1,
    endColumn: lines.length > 1 ? lines.at(-1).length + 1 : (last?.column || first?.column) + lines[0].length };
}
function stopped(tokens, position) { return !tokens[position] || tokens[position].kind === "eof" || boundaryWords.has(value(tokens[position])); }

// Recovery is iterative and consumes each skipped token once. In particular,
// semicolons inside loop headers and begin/case bodies cannot escape into the
// module parser as apparent cell instances.
export function skipProceduralStatement(tokens, position) {
  let cursor = position;
  const peek = () => value(tokens[cursor]);
  const takeGroup = (opening, closing) => {
    if (peek() !== opening) return;
    let depth = 0;
    do {
      const current = peek(); cursor++;
      if (current === opening) depth++;
      if (current === closing) depth--;
    } while (depth && !stopped(tokens, cursor));
  };
  const skipBalanced = () => {
    const endings = [groupEnds.get(peek())]; cursor++;
    while (endings.length && !stopped(tokens, cursor)) {
      const current = peek(); cursor++;
      if (groupEnds.has(current)) endings.push(groupEnds.get(current));
      else if (current === endings.at(-1) || endings.at(-1) === "join" && ["join_any", "join_none"].includes(current)) endings.pop();
    }
    if (peek() === ":") { cursor++; if (!stopped(tokens, cursor)) cursor++; }
  };
  const pending = ["statement"];
  while (pending.length && !stopped(tokens, cursor)) {
    const task = pending.pop();
    if (task === "else") { if (peek() === "else") { cursor++; pending.push("statement"); } continue; }
    const current = peek();
    if (groupEnds.has(current)) { skipBalanced(); continue; }
    if (current === "if") {
      cursor++; takeGroup("(", ")"); pending.push("else", "statement"); continue;
    }
    if (["for", "while", "repeat", "wait"].includes(current)) {
      cursor++; takeGroup("(", ")"); pending.push("statement"); continue;
    }
    if (["forever", "initial", "always", "always_ff", "always_comb", "always_latch"].includes(current)) {
      cursor++; pending.push("statement"); continue;
    }
    if (current === "#" || current === "@") {
      cursor++;
      if (peek() === "(") takeGroup("(", ")");
      else if (!stopped(tokens, cursor)) cursor++;
      pending.push("statement"); continue;
    }
    let depth = 0;
    while (!stopped(tokens, cursor)) {
      const token = peek();
      if (depth === 0 && ["end", "endcase", "else", "endtask", "endfunction", "endgenerate"].includes(token)) break;
      cursor++;
      if (token === "(" || token === "{") depth++;
      else if (token === ")" || token === "}") depth = Math.max(0, depth - 1);
      else if (token === ";" && depth === 0) break;
    }
    if (cursor === position && !stopped(tokens, cursor)) cursor++;
  }
  return cursor;
}

export function parseAlwaysBlock(tokens, position, { parseConnection }) {
  const first = tokens[position];
  let cursor = position + 1, statementCount = 0;
  const diagnostics = [];
  const peek = () => value(tokens[cursor]);
  const take = () => tokens[cursor++];
  const report = (code, message, firstToken, lastToken = firstToken) => {
    if (diagnostics.length < MAXIMUM_DIAGNOSTICS) diagnostics.push({ severity: "warning", code,
      operation: "netlist.always.resolve", partial: true, message,
      span: span(firstToken, lastToken), line: firstToken.line, column: firstToken.column });
  };
  const budget = (depth) => {
    if (depth > MAXIMUM_DEPTH || ++statementCount > MAXIMUM_STATEMENTS || cursor - position > MAXIMUM_BLOCK_TOKENS) {
      const error = new Error("Procedural syntax budget exceeded"); error.code = "always-lowering-budget"; throw error;
    }
  };
  const delimited = (opening, closing) => {
    if (peek() !== opening) return null;
    take(); const start = cursor; let depth = 1;
    while (!stopped(tokens, cursor)) {
      const current = peek();
      if (depth === 1 && [";", "begin", "end", "endcase"].includes(current)) return null;
      if (current === opening) depth++;
      else if (current === closing && --depth === 0) { const result = tokens.slice(start, cursor); take(); return result; }
      take();
      if (cursor - position > MAXIMUM_BLOCK_TOKENS) budget(MAXIMUM_DEPTH + 1);
    }
    return null;
  };
  const unsupported = (firstToken, code = "always-unsupported-statement", message = "Unsupported procedural statement") => {
    cursor = skipProceduralStatement(tokens, cursor);
    const nodeSpan = span(firstToken, tokens[Math.max(position, cursor - 1)]);
    report(code, message, firstToken, tokens[Math.max(position, cursor - 1)]);
    return { kind: "unsupported", code, keyword: firstToken.value, span: nodeSpan };
  };
  const expression = (expressionTokens) => expressionTokens?.length ? parseConnection(expressionTokens) : null;
  const blockLabel = (colon) => {
    const token = tokens[cursor];
    if (token?.kind === "identifier" && (token.escaped ||
        /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(token.value) && !blockLabelKeywords.has(token.value))) return take().value;
    report("always-unsupported-statement", "Expected an identifier after the block label colon", colon);
    return null;
  };
  const statement = (depth = 0) => {
    budget(depth);
    const start = tokens[cursor];
    if (stopped(tokens, cursor)) return { kind: "unsupported", code: "always-unsupported-statement", keyword: "missing", span: span(start) };
    if (peek() === ";") { take(); return { kind: "block", statements: [], span: span(start) }; }
    if (peek() === "begin") {
      take(); let name = null;
      if (peek() === ":") name = blockLabel(take());
      const statements = [];
      while (!stopped(tokens, cursor) && peek() !== "end") {
        const before = cursor; statements.push(statement(depth + 1));
        if (cursor === before) break;
      }
      if (peek() === "end") {
        take();
        if (peek() === ":") {
          const colon = take(), closingName = blockLabel(colon);
          if (closingName !== null && closingName !== name) report("always-unsupported-statement",
            name === null ? "An end label requires a matching named begin block" : "The end label must match the begin label", colon, tokens[cursor - 1]);
        }
      } else {
        report("always-unsupported-statement", "Unterminated procedural block", start);
        statements.push({ kind: "unsupported", code: "always-unsupported-statement", keyword: "begin", span: span(start) });
      }
      return { kind: "block", statements, ...(name !== null ? { name } : {}), span: span(start, tokens[cursor - 1]) };
    }
    if (peek() === "if") {
      take(); const condition = expression(delimited("(", ")"));
      if (!condition) return unsupported(start);
      const consequent = statement(depth + 1);
      let alternate = null;
      if (peek() === "else") { take(); alternate = statement(depth + 1); }
      return { kind: "if", condition, consequent, alternate, span: span(start, tokens[cursor - 1]) };
    }
    if (peek() === "case") {
      take(); const caseExpression = expression(delimited("(", ")")), items = [];
      if (!caseExpression) return unsupported(start);
      while (!stopped(tokens, cursor) && peek() !== "endcase") {
        budget(depth + 1); const itemStart = tokens[cursor]; let isDefault = false;
        const labels = [], currentLabel = []; let nesting = 0, ternaryDepth = 0;
        if (peek() === "default") { take(); isDefault = true; }
        else {
          while (!stopped(tokens, cursor)) {
            const current = peek();
            if (!nesting && !ternaryDepth && current === ":") break;
            if (!nesting && !ternaryDepth && [";", "end", "endcase"].includes(current)) break;
            if (!nesting && !ternaryDepth && current === ",") { labels.push(expression(currentLabel.splice(0))); take(); continue; }
            if (current === "(" || current === "{") nesting++;
            if (current === ")" || current === "}") nesting--;
            if (!nesting && current === "?") ternaryDepth++;
            if (!nesting && current === ":" && ternaryDepth) ternaryDepth--;
            currentLabel.push(take());
            if (cursor - position > MAXIMUM_BLOCK_TOKENS) budget(MAXIMUM_DEPTH + 1);
          }
          labels.push(expression(currentLabel));
        }
        if (peek() === ":") take();
        else {
          // A default item also requires a colon. Keep the following endcase
          // available to the case reader so recovery does not escape the block.
          if (!stopped(tokens, cursor) && !["end", "endcase"].includes(peek())) cursor = skipProceduralStatement(tokens, cursor);
          const itemEnd = tokens[Math.max(position, cursor - 1)];
          report("always-unsupported-statement", "Expected ':' after case item label", itemStart, itemEnd);
          items.push({ labels, default: isDefault,
            body: { kind: "unsupported", code: "always-unsupported-statement", keyword: itemStart.value, span: span(itemStart, itemEnd) },
            span: span(itemStart, itemEnd) });
          if (!isDefault) break;
          continue;
        }
        const before = cursor, body = statement(depth + 1);
        items.push({ labels, default: isDefault, body, span: span(itemStart, tokens[cursor - 1]) });
        if (cursor === before) break;
      }
      if (peek() === "endcase") take();
      else {
        report("always-unsupported-statement", "Unterminated case statement", start);
        items.push({ labels: [], default: false, body: { kind: "unsupported", code: "always-unsupported-statement", keyword: "case", span: span(start) }, span: span(start) });
      }
      return { kind: "case", expression: caseExpression, items, span: span(start, tokens[cursor - 1]) };
    }
    if (groupEnds.has(peek()) || ["for", "while", "repeat", "forever", "wait", "#", "@", "initial"].includes(peek())) return unsupported(start);
    const assignmentStart = cursor; let nesting = 0, operatorPosition = -1;
    while (!stopped(tokens, cursor)) {
      const current = peek();
      if (!nesting && [";", "end", "endcase", "else"].includes(current)) break;
      if (current === "(" || current === "{") nesting++;
      else if (current === ")" || current === "}") nesting--;
      if (!nesting && ["=", "<="].includes(current) && operatorPosition < 0) operatorPosition = cursor;
      take();
      if (cursor - position > MAXIMUM_BLOCK_TOKENS) budget(MAXIMUM_DEPTH + 1);
    }
    const end = cursor;
    const terminated = peek() === ";";
    if (terminated) take();
    if (!terminated || operatorPosition < 0 || end === operatorPosition + 1) {
      if (cursor === assignmentStart && !stopped(tokens, cursor)) take();
      report("always-unsupported-statement", "Expected procedural assignment", start, tokens[cursor - 1]);
      return { kind: "unsupported", code: "always-unsupported-statement", keyword: start.value, span: span(start, tokens[cursor - 1]) };
    }
    return { kind: "assign", assignmentKind: tokens[operatorPosition].value,
      lhsConnection: expression(tokens.slice(assignmentStart, operatorPosition)),
      rhsConnection: expression(tokens.slice(operatorPosition + 1, end)), span: span(start, tokens[cursor - 1]) };
  };
  let sensitivity = { kind: "star", implicit: true }, body;
  try {
    if (peek() === "@") {
      take(); sensitivity = { kind: "list", items: [] };
      if (peek() === "*") { take(); sensitivity = { kind: "star" }; }
      else {
        const list = delimited("(", ")");
        if (list?.length === 1 && value(list[0]) === "*") sensitivity = { kind: "star" };
        else if (list) {
          let start = 0, nesting = 0;
          for (let index = 0; index <= list.length; index++) {
            const current = value(list[index]);
            if (current === "(" || current === "{") nesting++;
            if (current === ")" || current === "}") nesting--;
            if (index === list.length || !nesting && ["or", ","].includes(current)) {
              const itemTokens = list.slice(start, index), edge = ["posedge", "negedge"].includes(value(itemTokens[0])) ? value(itemTokens.shift()) : "level";
              if (itemTokens.length) sensitivity.items.push({ edge, signal: expression(itemTokens), span: span(list[start], list[index - 1]) });
              else report("always-unsupported-sensitivity", "Empty sensitivity item", list[start] || first);
              start = index + 1;
            }
          }
        } else report("always-unsupported-sensitivity", "Expected sensitivity list or star", tokens[cursor] || first);
      }
    } else if (!["always_comb", "always_latch"].includes(first.value)) {
      sensitivity = { kind: "list", items: [] };
      report("always-unsupported-sensitivity", "Missing always sensitivity control", first);
    }
    const bodyStart = cursor; body = statement();
    if (cursor === bodyStart && !stopped(tokens, cursor)) cursor = skipProceduralStatement(tokens, cursor);
  } catch (error) {
    if (error.code !== "always-lowering-budget") throw error;
    report(error.code, error.message, first);
    cursor = skipProceduralStatement(tokens, position);
    body = { kind: "unsupported", code: error.code, keyword: first.value, span: span(first, tokens[cursor - 1]) };
  }
  return { position: cursor, block: { kind: first.value, sensitivity, body,
    syntaxStatus: diagnostics.length ? "partial" : "valid", span: span(first, tokens[cursor - 1]) }, diagnostics };
}
