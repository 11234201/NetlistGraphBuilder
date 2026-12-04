// Shared structural expression grammar. Parameter evaluation and later RTL
// operator analysis consume this AST; neither owns a second precedence table.
// Precedence/associativity cross-check: Yosys Verilog grammar, OP_POW is
// right-associative and UNARY_OPS has higher precedence (no runtime dependency).
// https://github.com/YosysHQ/yosys/blob/main/frontends/verilog/verilog_parser.y
const binaryPrecedence = new Map([
  ["||", 1], ["&&", 2], ["|", 3], ["^", 4], ["~^", 4], ["^~", 4], ["&", 5],
  ["==", 6], ["!=", 6], ["===", 6], ["!==", 6],
  ["<", 7], ["<=", 7], [">", 7], [">=", 7],
  ["<<", 8], [">>", 8], ["<<<", 8], [">>>", 8],
  ["+", 9], ["-", 9], ["*", 10], ["/", 10], ["%", 10], ["**", 11]
]);
const unaryOperators = new Set(["+", "-", "!", "~", "&", "~&", "|", "~|", "^", "~^", "^~"]);
const operators = ["<<<", ">>>", "===", "!==", "**", "<<", ">>", "<=", ">=", "==", "!=", "&&", "||", "~&", "~|", "~^", "^~", "+:", "-:"];
const operatorStarts = new Set("+-*/%<>&|^~!?:=");

export function readExpressionOperator(source, index) {
  const first = source[index];
  if (!operatorStarts.has(first)) return null;
  return operators.find((operator) => source.startsWith(operator, index)) || first;
}

export function tokenizeExpression(source, options = {}) {
  const text = String(source), tokens = [], diagnostics = [];
  const report = (entry) => { if (diagnostics.length < 200) diagnostics.push(entry); };
  const maximumTokens = boundedLimit(options.maximumTokens, 100000);
  let index = 0, line = options.line || 1, column = options.column || 1;
  const advance = () => { const char = text[index++]; if (char === "\n") { line++; column = 1; } else column++; return char; };
  const consume = (length) => { const start = index; while (index - start < length) advance(); return text.slice(start, index); };
  const push = (kind, raw, startLine, startColumn, value = raw) => tokens.push({ kind, value, raw,
    span: { line: startLine, column: startColumn, endLine: line, endColumn: column } });
  while (index < text.length) {
    if (/\s/.test(text[index])) { advance(); continue; }
    if (tokens.length >= maximumTokens) {
      report(diagnostic("expression-token-limit", "Expression token budget exceeded", { line, column }));
      break;
    }
    if (text.startsWith("//", index)) { while (index < text.length && text[index] !== "\n") advance(); continue; }
    if (text.startsWith("/*", index)) {
      const start = { line, column }; consume(2);
      while (index < text.length && !text.startsWith("*/", index)) advance();
      if (index >= text.length) report(diagnostic("expression-comment-unclosed", "Unclosed expression comment", start));
      else consume(2);
      continue;
    }
    if (text.startsWith("(*", index)) {
      const start = { line, column }; consume(2); let quoted = false;
      while (index < text.length) {
        if (!quoted && text.startsWith("*)", index)) break;
        const char = advance();
        if (quoted && char === "\\" && index < text.length) advance();
        else if (char === '"') quoted = !quoted;
      }
      if (index >= text.length) report(diagnostic("expression-attribute-unclosed", "Unclosed expression attribute", start));
      else consume(2);
      continue;
    }
    const startLine = line, startColumn = column, remaining = text.slice(index);
    if (text[index] === "\\") {
      let raw = advance(); while (index < text.length && !/\s/.test(text[index])) raw += advance();
      push("identifier", raw, startLine, startColumn, raw.slice(1)); tokens.at(-1).escaped = true; continue;
    }
    const literal = remaining.match(/^(?:(?:\d[\d_]*\s*)?'[sS]?[bBdDhHoO]\s*[0-9a-fA-FxXzZ?_]+|'[01xXzZ]|\d[\d_]*)/);
    if (literal) { push("literal", consume(literal[0].length), startLine, startColumn); continue; }
    const identifier = remaining.match(/^[A-Za-z_$][A-Za-z0-9_$]*/);
    if (identifier) { push("identifier", consume(identifier[0].length), startLine, startColumn); continue; }
    const operator = readExpressionOperator(text, index);
    if (operator) { push("punctuation", consume(operator.length), startLine, startColumn); continue; }
    const char = advance();
    if ("+-*/%<>&|^~!?:()[]{},.".includes(char)) push("punctuation", char, startLine, startColumn);
    else {
      push("invalid", char, startLine, startColumn);
      report(diagnostic("expression-token-invalid", "Unsupported expression character", { line: startLine, column: startColumn }));
    }
  }
  tokens.push({ kind: "eof", value: "<eof>", raw: "", span: { line, column, endLine: line, endColumn: column } });
  return { tokens, diagnostics };
}

export function parseExpression(sourceOrTokens, options = {}) {
  return parse(sourceOrTokens, options, false);
}

export function parseRangeExpression(sourceOrTokens, options = {}) {
  return parse(sourceOrTokens, options, true);
}

function parse(sourceOrTokens, options, range) {
  const lexical = normalizeTokens(sourceOrTokens, options), diagnostics = [...lexical.diagnostics];
  const tokens = lexical.tokens, maximumDepth = boundedLimit(options.maximumDepth, 128);
  const maximumNodes = boundedLimit(options.maximumNodes, 100000);
  let position = 0, nodeCount = 0;
  const peek = () => tokens[position] || tokens.at(-1);
  const take = () => { const token = peek(); if (position < tokens.length - 1) position++; return token; };
  const is = (value) => peek().kind === "punctuation" && peek().value === value;
  const expect = (value) => { if (!is(value)) fail("expression-syntax", `Expected '${value}'`); return take(); };
  const fail = (code, message, token = peek()) => { throw new ExpressionSyntaxError(code, message, token.span); };
  const node = (kind, fields, first, last = first) => {
    if (++nodeCount > maximumNodes) fail("expression-node-limit", "Expression node budget exceeded", first);
    return { kind, ...fields, span: joinSpan(first.span || first, last.span || last) };
  };
  const expression = (minimumPrecedence = 0, depth = 0) => {
    if (depth > maximumDepth) fail("expression-depth-limit", "Expression nesting budget exceeded");
    let left = primary(depth + 1);
    while (true) {
      if (is("?") && minimumPrecedence <= 0) {
        take(); const thenValue = expression(0, depth + 1); expect(":");
        const elseValue = expression(0, depth + 1);
        left = node("ternary", { condition: left, thenValue, elseValue }, left, elseValue); continue;
      }
      const operator = peek().kind === "punctuation" ? peek().value : null;
      const precedence = binaryPrecedence.get(operator);
      if (precedence === undefined || precedence < minimumPrecedence) break;
      take(); const right = expression(operator === "**" ? precedence : precedence + 1, depth + 1);
      left = node("binary", { operator, left, right }, left, right);
    }
    return left;
  };
  const primary = (depth) => {
    if (depth > maximumDepth) fail("expression-depth-limit", "Expression nesting budget exceeded");
    const first = take(); let value;
    if (first.kind === "literal") value = node("literal", { text: first.raw }, first);
    else if (first.kind === "identifier") {
      let name = first.value, displayName = first.raw;
      const path = [{ name: first.value, escaped: Boolean(first.escaped) }];
      while (is(".")) {
        take(); const part = take(); if (part.kind !== "identifier") fail("expression-syntax", "Expected hierarchical name", part);
        name += "." + part.value; displayName += "." + part.raw;
        path.push({ name: part.value, escaped: Boolean(part.escaped) });
      }
      value = node("reference", { rootName: name, displayName, escapedRoot: Boolean(first.escaped), path }, first, tokens[position - 1]);
      if (is("(")) {
        take(); const args = [];
        if (!is(")")) {
          args.push(expression(0, depth + 1));
          while (is(",")) { take(); args.push(expression(0, depth + 1)); }
        }
        const last = expect(")");
        value = ["$signed", "$unsigned"].includes(name) && args.length === 1
          ? node("cast", { signed: name === "$signed", value: args[0] }, first, last)
          : node("call", { name, args }, first, last);
      }
    } else if (first.value === "(") {
      value = expression(0, depth + 1); const last = expect(")");
      value = node("group", { value }, first, last);
    } else if (first.value === "{") {
      const firstItem = expression(0, depth + 1);
      if (is("{")) {
        take(); const items = [expression(0, depth + 1)];
        while (is(",")) { take(); items.push(expression(0, depth + 1)); }
        const close = expect("}"), last = expect("}");
        value = node("repeat", { count: firstItem, item: node("concat", { items }, items[0], close) }, first, last);
      } else {
        const items = [firstItem]; while (is(",")) { take(); items.push(expression(0, depth + 1)); }
        value = node("concat", { items }, first, expect("}"));
      }
    } else if (first.kind === "punctuation" && unaryOperators.has(first.value)) {
      const operand = expression(12, depth + 1);
      value = node("unary", { operator: first.value, value: operand }, first, operand);
    } else fail("expression-syntax", "Expected expression operand", first);
    while (is("[")) {
      take(); const left = expression(0, depth + 1); let selector;
      if (is(":")) { take(); selector = { kind: "range", left, right: expression(0, depth + 1) }; }
      else if (is("+:") || is("-:")) { const direction = take().value; selector = { kind: "indexed-range", direction, start: left, width: expression(0, depth + 1) }; }
      else selector = { kind: "bit", index: left };
      value = node("select", { value, selector }, value, expect("]"));
    }
    return value;
  };
  try {
    let result;
    if (range) {
      const first = expect("["), left = expression(); expect(":"); const right = expression();
      result = node("range", { left, right }, first, expect("]"));
    } else result = expression();
    if (peek().kind !== "eof") fail("expression-syntax", "Unexpected trailing expression tokens");
    if (diagnostics.length) return { expression: { kind: "unsupported", text: expressionText(sourceOrTokens), span: result.span }, diagnostics, nodeCount };
    return { expression: result, diagnostics, nodeCount };
  } catch (error) {
    if (!(error instanceof ExpressionSyntaxError)) throw error;
    if (diagnostics.length < 200) diagnostics.push(diagnostic(error.code, error.message, error.span));
    return { expression: { kind: "unsupported", text: expressionText(sourceOrTokens), span: error.span }, diagnostics, nodeCount };
  }
}

function normalizeTokens(sourceOrTokens, options) {
  if (!Array.isArray(sourceOrTokens)) return tokenizeExpression(sourceOrTokens, options);
  const tokens = [], diagnostics = [], maximumTokens = boundedLimit(options.maximumTokens, 100000);
  for (const token of sourceOrTokens) {
    if (token.kind === "eof") continue;
    const lexical = tokenizeExpression(token.raw ?? token.value ?? "", {
      ...options, maximumTokens: Math.max(1, maximumTokens - tokens.length),
      line: token.span?.line || token.line || 1, column: token.span?.column || token.column || 1
    });
    tokens.push(...lexical.tokens.slice(0, -1)); diagnostics.push(...lexical.diagnostics.slice(0, 200 - diagnostics.length));
    if (tokens.length >= maximumTokens) {
      if (diagnostics.length < 200) diagnostics.push(diagnostic("expression-token-limit", "Expression token budget exceeded", token.span || token)); break;
    }
  }
  const span = tokens.at(-1)?.span || { line: 1, column: 1, endLine: 1, endColumn: 1 };
  tokens.push({ kind: "eof", value: "<eof>", raw: "", span });
  return { tokens, diagnostics };
}

class ExpressionSyntaxError extends Error {
  constructor(code, message, span) { super(message); this.code = code; this.span = span; }
}

function boundedLimit(value, fallback) {
  return Number.isFinite(Number(value)) ? Math.max(1, Math.min(fallback, Math.trunc(Number(value)))) : fallback;
}

function joinSpan(first, last) {
  return { line: first.line, column: first.column, endLine: last.endLine || last.line, endColumn: last.endColumn || last.column };
}

function diagnostic(code, message, span) {
  return { code, severity: "warning", message, partial: true,
    ...(span?.line ? { span, line: span.line, column: span.column } : {}) };
}

function expressionText(sourceOrTokens) {
  return Array.isArray(sourceOrTokens) ? sourceOrTokens.filter((token) => token.kind !== "eof").map((token) => token.raw ?? token.value ?? "").join(" ") : String(sourceOrTokens);
}
