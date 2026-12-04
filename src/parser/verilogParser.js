import {
  addAssign,
  addCell,
  addEntityAttributes,
  createDesign,
  createModule,
  ensureNet,
  ensurePort,
  isExpandableRange,
  vectorRangeDiagnostic
} from "../netlist/model.js";
import { parseAttributeComment } from "./netlistAttributes.js";
import { parseExpression, parseRangeExpression, readExpressionOperator } from "./constant_expression.js";

const PUNCTUATION = new Set(["(", ")", ";", ",", ".", "=", "{", "}", "#", "@"]);
const DECLARATION_QUALIFIERS = new Set(["wire", "reg", "logic", "signed", "unsigned", "supply0", "supply1"]);
const PORT_DIRECTIONS = new Set(["input", "output", "inout"]);
const MAXIMUM_PARSER_DIAGNOSTICS = 1000;

export function parseVerilog(source) {
  const attributeComments = [];
  const diagnostics = [];
  const tokens = tokenize(source, attributeComments, diagnostics);
  const parser = new StructuralParser(tokens, attributeComments);
  parser.design.diagnostics = diagnostics;
  return parser.parseDesign();
}

export function tokenize(source, attributeComments = null, diagnostics = null) {
  const tokens = [];
  let index = 0;
  let line = 1;
  let column = 1;

  const advance = () => {
    const char = source[index++];
    if (char === "\n") {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
    return char;
  };

  const pushToken = (kind, value, raw, startLine, startColumn, extra = {}) => {
    tokens.push({
      kind,
      value,
      raw,
      displayName: extra.displayName || value,
      escaped: Boolean(extra.escaped),
      line: startLine,
      column: startColumn
    });
  };

  const readRange = () => {
    const start = index;
    let parentheses = 0;
    while (index < source.length) {
      const next = source[index];
      if (next === ";" || (next === ")" && parentheses === 0)) break;
      if (next === "(") parentheses++;
      if (next === ")") parentheses--;
      if (advance() === "]") break;
    }
    return source.slice(start, index);
  };

  while (index < source.length) {
    const char = source[index];

    if (/\s/.test(char)) {
      advance();
      continue;
    }

    if (char === "/" && source[index + 1] === "/") {
      const startLine = line;
      advance();
      advance();
      let commentText = "";
      while (index < source.length && source[index] !== "\n") {
        commentText += advance();
      }
      if (attributeComments) {
        const parsed = parseAttributeComment(commentText.replace(/\r$/, ""), startLine);
        if (parsed) attributeComments.push(parsed);
      }
      continue;
    }

    if (char === "/" && source[index + 1] === "*") {
      advance();
      advance();
      while (index < source.length) {
        if (source[index] === "*" && source[index + 1] === "/") {
          advance();
          advance();
          break;
        }
        advance();
      }
      continue;
    }

    const startLine = line;
    const startColumn = column;

    if (char === "(" && source[index + 1] === "*" && source[index + 2] !== ")" && tokens.at(-1)?.raw !== "@") {
      advance();
      advance();
      let quoted = false;
      let depth = 1;
      while (depth && index < source.length) {
        const c = advance();
        if (quoted && c === "\\") {
          if (index < source.length) advance();
        } else if (c === '"') quoted = !quoted;
        else if (!quoted && c === "(" && source[index] === "*") {
          advance();
          depth++;
        } else if (!quoted && c === "*" && source[index] === ")") {
          advance();
          depth--;
        } else if (!quoted && c === "/" && source[index] === "/") {
          while (index < source.length && source[index] !== "\n") advance();
        } else if (!quoted && c === "/" && source[index] === "*") {
          advance();
          while (index < source.length) {
            if (advance() === "*" && source[index] === "/") { advance(); break; }
          }
        } else if (!quoted && c === "\\") {
          while (index < source.length && !/\s/.test(source[index])) advance();
        }
      }
      if (depth) diagnostics?.push({ severity: "error", code: "unterminated-attribute",
        line: startLine, column: startColumn, message: "Unterminated Verilog attribute block" });
      continue;
    }

    const operator = readExpressionOperator(source, index);
    if (operator || PUNCTUATION.has(char)) {
      const value = operator || char;
      pushToken("punctuation", value, value, startLine, startColumn);
      for (let offset = 0; offset < value.length; offset++) advance();
      continue;
    }

    if (char === "[") {
      const raw = readRange();
      pushToken(
        "identifier",
        raw.replace(/\s+/g, ""),
        raw,
        startLine,
        startColumn
      );
      continue;
    }

    if (char === "\\") {
      let raw = advance();
      let value = "";
      while (index < source.length && !/\s/.test(source[index])) {
        value += source[index];
        raw += advance();
      }
      pushToken("identifier", value, raw, startLine, startColumn, {
        displayName: `\\${value}`,
        escaped: true
      });
      continue;
    }

    const start = index;
    let value = "";
    while (
      index < source.length &&
      !/\s/.test(source[index]) &&
      !PUNCTUATION.has(source[index]) &&
      !readExpressionOperator(source, index)
    ) {
      if (source[index] === "[") {
        if (PORT_DIRECTIONS.has(value) || DECLARATION_QUALIFIERS.has(value)) break;
        value += readRange().replace(/\s+/g, "");
      } else {
        value += advance();
      }
    }
    pushToken("identifier", value, source.slice(start, index), startLine, startColumn);
  }

  tokens.push({
    kind: "eof",
    value: "<eof>",
    raw: "",
    displayName: "<eof>",
    escaped: false,
    line,
    column
  });
  return tokens;
}

class StructuralParser {
  constructor(tokens, attributeComments = []) {
    this.tokens = tokens;
    this.attributeComments = attributeComments;
    this.commentIndex = 0;
    this.position = 0;
    this.design = createDesign();
  }

  parseDesign() {
    while (!this.isEof()) {
      if (this.peekValue() === "module") {
        const module = this.parseModule();
        if (module) {
          this.design.modules.push(module);
        }
      } else {
        this.consume();
      }
    }
    return this.design;
  }

  parseModule() {
    const moduleToken = this.expectValue("module");
    const nameToken = this.expectIdentifier("module name");
    if (!nameToken) {
      this.skipUntilValue("endmodule");
      return null;
    }

    const module = createModule(nameToken.value, nameToken.displayName, {
      line: moduleToken.line,
      column: moduleToken.column
    });

    if (this.matchValue("#")) {
      if (this.matchValue("(")) appendParameterDefinitions(module, this.readParenthesizedTokens());
      else warn(module, this.peek(), "parameter-list-invalid", "Expected parenthesized module parameter declarations");
    }
    if (this.matchValue("(")) {
      let headerDirection = "unknown";
      let headerRange = null;
      let headerRangeExpression = null;
      let headerSigned = false;
      while (!this.isEof() && !this.matchValue(")")) {
        const token = this.consume();
        if (token.kind !== "identifier") continue;
        if (!token.escaped && PORT_DIRECTIONS.has(token.value)) {
          headerDirection = token.value;
          headerRange = null;
          headerRangeExpression = null;
          headerSigned = false;
          continue;
        }
        if (!token.escaped && token.value.startsWith("[")) {
          headerRange = parseRangeToken(module, token);
          headerRangeExpression = parseRangeStructure(module, token);
          continue;
        }
        if (!token.escaped && DECLARATION_QUALIFIERS.has(token.value)) {
          if (token.value === "signed" || token.value === "unsigned") headerSigned = token.value === "signed";
          continue;
        }
        declareSignal(module, token, headerDirection, headerRange, headerRangeExpression, headerSigned);
      }
    }
    this.matchValue(";");

    while (!this.isEof() && this.peekValue() !== "endmodule") {
      const value = this.peekValue();
      if (PORT_DIRECTIONS.has(value)) {
        this.parseDeclaration(module, value);
      } else if (value === "wire") {
        this.parseDeclaration(module, "wire");
      } else if (value === "assign") {
        this.parseAssign(module);
      } else if (value === "parameter" || value === "localparam") {
        const declaration = this.consumeUntilValue(";"); this.matchValue(";"); appendParameterDefinitions(module, declaration);
      } else if (["reg", "logic", "supply0", "supply1"].includes(value)) {
        warn(module, this.peek(), "unsupported-declaration", "Skipped unsupported " + value + " declaration");
        this.skipStatement();
      } else if (this.isCellInstanceStart()) {
        this.parseCellInstance(module);
      } else {
        this.skipStatement();
      }
    }

    const moduleStartLine = moduleToken.line;
    const matchedEnd = this.matchValue("endmodule");
    const endToken = matchedEnd ? this.tokens[this.position - 1] : this.peek();
    const moduleEndLine = endToken?.line ?? moduleStartLine;
    const firstComment = this.commentIndex;
    while (this.attributeComments[this.commentIndex]?.entries[0]?.line <= moduleEndLine) this.commentIndex++;
    bindModuleAttributeComments(module, this.attributeComments.slice(firstComment, this.commentIndex));
    return module;
  }

  parseDeclaration(module, declarationKind) {
    this.consume();
    const direction = declarationKind === "wire" ? null : declarationKind;
    let range = null;
    let rangeExpression = null;
    let signed = false;

    while (!this.isEof() && !this.matchValue(";")) {
      const token = this.consume();
      if (token.kind !== "identifier") {
        continue;
      }
      if (!token.escaped && token.value.startsWith("[")) {
        range = parseRangeToken(module, token);
        rangeExpression = parseRangeStructure(module, token);
        continue;
      }
      if (!token.escaped && DECLARATION_QUALIFIERS.has(token.value)) {
        if (token.value === "signed" || token.value === "unsigned") signed = token.value === "signed";
        continue;
      }

      declareSignal(module, token, direction, range, rangeExpression, signed);
      if (this.matchValue("=")) {
        warn(module, token, "unsupported-inline-assignment", "Skipped inline net initializer");
        let depth = 0;
        while (!this.isEof() && this.peekValue() !== ";" && (depth || this.peekValue() !== ",")) {
          const value = this.peekValue();
          this.consume();
          if (value === "(" || value === "{") depth++;
          if (value === ")" || value === "}") depth--;
        }
      }
    }
  }

  parseAssign(module) {
    const assignToken = this.expectValue("assign");
    const lhsTokens = this.consumeUntilValue("=");
    this.matchValue("=");
    const rhsTokens = this.consumeUntilValue(";");
    this.matchValue(";");
    const lhs = parseConnectionTokens(lhsTokens);
    const rhs = parseConnectionTokens(rhsTokens);

    if (isWritableConnection(lhs) && isWiringConnection(rhs)) {
      addAssign(module, {
        lhs: lhs.name || tokensText(lhsTokens),
        lhsDisplayName: lhs.displayName || tokensText(lhsTokens),
        rhs: rhs.name || tokensText(rhsTokens),
        rhsDisplayName: rhs.displayName || tokensText(rhsTokens),
        lhsConnection: lhs,
        rhsConnection: rhs,
        ...(rhs.literal ? { rhsKind: "literal" } : {}),
        span: { line: assignToken.line, column: assignToken.column }
      });
    } else {
      if (!module.unsupportedAssigns) module.unsupportedAssigns = [];
      module.unsupportedAssigns.push({ lhsConnection: lhs, rhsConnection: rhs,
        syntax: { lhs: tokensText(lhsTokens), rhs: tokensText(rhsTokens) },
        span: { line: assignToken.line, column: assignToken.column } });
      appendModuleDiagnostic(module, {
        severity: "warning",
        code: "unsupported-assign-expression",
        moduleName: module.name,
        span: { line: assignToken.line, column: assignToken.column },
        message: "Skipped unsupported assign statement",
        line: assignToken.line,
        column: assignToken.column
      });
    }
  }

  parseCellInstance(module) {
    const typeToken = this.expectIdentifier("cell type");
    if (!typeToken) {
      this.skipStatement();
      return;
    }
    let parameterOverrides = null;
    if (this.matchValue("#")) {
      if (this.matchValue("(")) parameterOverrides = parseParameterOverrides(module, this.readParenthesizedTokens());
      else warn(module, this.peek(), "parameter-override-invalid", "Expected parenthesized instance parameter overrides");
    }
    do {
      this.parseCellInstanceOfType(module, typeToken, parameterOverrides);
    } while (this.matchValue(","));
    this.matchValue(";");
  }

  parseCellInstanceOfType(module, typeToken, parameterOverrides = null) {
    const instanceToken = this.expectIdentifier("instance name");
    const pins = [];

    if (!instanceToken || !this.matchValue("(")) {
      this.skipStatement();
      return;
    }

    while (!this.isEof()) {
      if (this.matchValue(")")) {
        break;
      }
      if (this.matchValue(",")) {
        continue;
      }
      if (!this.matchValue(".")) {
        warn(module, this.peek(), "unsupported-positional-ports", "Skipped instance with unsupported positional port connections");
        this.skipParenthesized();
        return;
      }

      const pinToken = this.expectIdentifier("pin name");
      if (!pinToken || !this.matchValue("(")) {
        continue;
      }
      const connection = this.readConnectionNet();
      this.matchValue(")");

      if (hasUnsupportedConnection(connection)) {
        warn(module, pinToken, "unsupported-pin-expression", "Unsupported pin connection expression");
      }

      pins.push({
        pin: pinToken.value,
        pinDisplayName: pinToken.displayName,
        ...(hasUnsupportedConnection(connection) ? { span: tokenSpan(pinToken) } : {}),
        net: connection?.kind === "reference" ? connection.name : "",
        netDisplayName: connection?.kind === "reference" ? connection.displayName : "",
        ...(connection?.kind === "reference" ? { reference: connection } : {}),
        ...(connection?.kind === "reference" && connection.displayName.startsWith("\\") ? { escaped: connection.escaped } : {}),
        ...(connection?.literal ? { netKind: "literal" } : {}),
        ...(connection && connection.kind !== "reference" ? { connection } : {})
      });
    }

    addCell(module, {
      type: typeToken.value,
      typeDisplayName: typeToken.displayName,
      instance: instanceToken.value,
      instanceDisplayName: instanceToken.displayName,
      pins,
      ...(parameterOverrides ? { parameterOverrides } : {}),
      span: { line: typeToken.line, column: typeToken.column }
    });
  }

  readConnectionNet() {
    let depth = 0;
    const tokens = [];

    while (!this.isEof()) {
      const value = this.peekValue();
      if (value === ")" && depth === 0) {
        break;
      }
      if (value === "(") {
        depth += 1;
        tokens.push(this.consume());
        continue;
      }
      if (value === ")") {
        depth -= 1;
        tokens.push(this.consume());
        continue;
      }
      tokens.push(this.consume());
    }

    return parseConnectionTokens(tokens);
  }

  consumeUntilValue(stopValue) {
    const tokens = [];
    while (!this.isEof() && this.peekValue() !== stopValue) {
      tokens.push(this.consume());
    }
    return tokens;
  }

  isCellInstanceStart() {
    if (this.peek(0).kind === "identifier" && this.peekValue(1) === "#" && this.peekValue(2) === "(") {
      let depth = 1, index = 3;
      for (; this.peek(index).kind !== "eof" && depth; index++) {
        const value = this.peekValue(index);
        if (value === ";" || value === "endmodule") return false;
        if (value === "(") depth++;
        else if (value === ")") depth--;
      }
      return depth === 0 && this.peek(index).kind === "identifier" && this.peekValue(index + 1) === "(";
    }
    return (
      this.peek(0).kind === "identifier" &&
      this.peek(1).kind === "identifier" &&
      this.peekValue(2) === "("
    );
  }

  skipParenthesized() {
    let depth = 1;
    while (depth && !this.isEof() && this.peekValue() !== ";") {
      const value = this.peekValue();
      this.consume();
      if (value === "(") depth++;
      if (value === ")") depth--;
    }
  }

  readParenthesizedTokens() {
    let depth = 1; const tokens = [];
    while (depth && !this.isEof() && this.peekValue() !== ";" && this.peekValue() !== "endmodule") {
      const value = this.peekValue(), token = this.consume();
      if (value === "(") depth++;
      else if (value === ")") depth--;
      if (depth) tokens.push(token);
    }
    return tokens;
  }

  skipStatement() {
    while (!this.isEof() && this.peekValue() !== ";" && this.peekValue() !== "endmodule") this.consume();
    this.matchValue(";");
  }

  skipUntilValue(value) {
    while (!this.isEof() && this.peekValue() !== value) {
      this.consume();
    }
  }

  expectIdentifier(label) {
    const token = this.consume();
    if (token.kind === "identifier") {
      return token;
    }
    this.design.diagnostics.push({
      severity: "error",
      message: `Expected ${label}`,
      line: token.line,
      column: token.column
    });
    return null;
  }

  expectValue(value) {
    const token = this.consume();
    if (token.value !== value) {
      this.design.diagnostics.push({
        severity: "error",
        message: `Expected ${value}`,
        line: token.line,
        column: token.column
      });
    }
    return token;
  }

  matchValue(value) {
    if (this.peekValue() === value) {
      this.consume();
      return true;
    }
    return false;
  }

  peek(offset = 0) {
    return this.tokens[this.position + offset] || this.tokens[this.tokens.length - 1];
  }

  peekValue(offset = 0) {
    const token = this.peek(offset);
    return token.escaped ? null : token.value;
  }

  consume() {
    return this.tokens[this.position++] || this.tokens[this.tokens.length - 1];
  }

  isEof() {
    return this.peek().kind === "eof";
  }
}

function parseConnectionTokens(tokens, depth = 0) {
  if (tokens.length === 0) return null;
  if (depth > 128) return { kind: "unsupported", text: "Connection nesting exceeds the supported depth" };
  const first = tokens[0];
  if (first.kind === "punctuation" && first.value === "{" && tokens.at(-1).kind === "punctuation" && tokens.at(-1).value === "}") {
    const items = [];
    let start = 1;
    let braceDepth = 0;
    for (let index = 1; index < tokens.length - 1; index += 1) {
      const value = tokens[index].escaped ? null : tokens[index].value;
      if (value === "{") braceDepth += 1;
      if (value === "}") braceDepth -= 1;
      if (depth + braceDepth > 128) return { kind: "unsupported", text: "Connection nesting exceeds the supported depth",
        span: tokenSpan(tokens[index]) };
      if (value === "," && braceDepth === 0) {
        items.push(parseConnectionTokens(tokens.slice(start, index), depth + 1));
        start = index + 1;
      }
    }
    items.push(parseConnectionTokens(tokens.slice(start, -1), depth + 1));
    if (items.every((item) => item && item.kind !== "unsupported")) {
      return { kind: "concat", items, span: { line: first.line, column: first.column } };
    }
  }
  const literal = !first.escaped && isLiteralToken(first.value);
  const isReference = first.escaped ||
    /^[A-Za-z_$][A-Za-z0-9_$]*(?:\[-?\d+(?::-?\d+)?\])?$/.test(first.value) || literal;
  if (first.kind === "identifier" && isReference && (tokens.length === 1 ||
      (tokens.length === 2 && !tokens[1].escaped && /^\[(-?\d+)(:-?\d+)?\]$/.test(tokens[1].value)))) {
    const suffix = tokens[1]?.value || "";
    const attached = !first.escaped && first.value.match(/^(.*?)\[(-?\d+)(?::(-?\d+))?\]$/);
    const selected = suffix.match(/^\[(-?\d+)(?::(-?\d+))?\]$/);
    const bounds = selected ? [selected[1], selected[2]] : attached ? [attached[2], attached[3]] : null;
    const rootName = attached ? attached[1] : first.value;
    return { kind: "reference", name: first.value + suffix,
      displayName: first.displayName + suffix, escaped: first.escaped && !suffix,
      ...(!literal ? { rootName, rootDisplayName: first.escaped ? first.displayName : rootName,
        escapedRoot: first.escaped,
        ...(bounds ? { selector: bounds[1] === undefined
          ? { kind: "bit", index: Number(bounds[0]) }
          : { kind: "range", left: Number(bounds[0]), right: Number(bounds[1]) } } : {}) } : {}),
      span: { line: first.line, column: first.column },
      ...(literal ? { literal: true } : {}) };
  }
  const parsed = parseExpression(tokens);
  const lowered = lowerConnectionExpression(parsed.expression, tokensText(tokens));
  return hasUnsupportedConnection(lowered)
    ? { kind: "unsupported", expression: parsed.expression, text: tokensText(tokens), span: parsed.expression.span }
    : lowered;
}

function lowerConnectionExpression(expression, syntax = "") {
  if (expression.kind === "reference") return { kind: "reference", name: expression.rootName,
    displayName: expression.displayName || expression.rootName, rootName: expression.rootName,
    rootDisplayName: expression.displayName || expression.rootName, escaped: expression.escapedRoot,
    escapedRoot: expression.escapedRoot, span: expression.span };
  if (expression.kind === "literal") return { kind: "reference", name: expression.text.replace(/\s/g, ""),
    displayName: expression.text, literal: true, span: expression.span };
  if (expression.kind === "unary" && expression.operator === "-" && expression.value.kind === "literal" && /^\d+$/.test(expression.value.text)) {
    return { kind: "reference", name: "-" + expression.value.text, displayName: "-" + expression.value.text, literal: true, span: expression.span };
  }
  if (expression.kind === "group") return { ...expression, value: lowerConnectionExpression(expression.value) };
  if (expression.kind === "concat") return { ...expression, items: expression.items.map((item) => lowerConnectionExpression(item)) };
  if (expression.kind === "repeat") return { ...expression, item: lowerConnectionExpression(expression.item) };
  if (expression.kind === "select") {
    const value = lowerConnectionExpression(expression.value), selector = expression.selector;
    const left = syntaxInteger(selector.kind === "bit" ? selector.index : selector.left), right = syntaxInteger(selector.right);
    if (value.kind === "reference" && !value.literal && (selector.kind === "bit" && left !== null || selector.kind === "range" && left !== null && right !== null)) {
      const suffix = selector.kind === "bit" ? `[${left}]` : `[${left}:${right}]`;
      return { ...value, name: value.name + suffix, displayName: value.displayName + (value.escapedRoot ? " " : "") + suffix,
        escaped: false, selector: selector.kind === "bit" ? { kind: "bit", index: left } : { kind: "range", left, right },
        selectorExpression: selector, span: expression.span };
    }
    return { ...expression, value };
  }
  return { kind: "unsupported", expression, text: syntax || expression.text || "", span: expression.span };
}

function syntaxInteger(expression) {
  if (!expression) return null;
  if (expression.kind === "literal" && /^\d[\d_]*$/.test(expression.text)) {
    const value = Number(expression.text.replace(/_/g, "")); return Number.isSafeInteger(value) ? value : null;
  }
  if (expression.kind === "unary" && expression.operator === "-" && expression.value.kind === "literal" && /^\d[\d_]*$/.test(expression.value.text)) {
    const value = -Number(expression.value.text.replace(/_/g, "")); return Number.isSafeInteger(value) ? value : null;
  }
  return null;
}

function isWiringConnection(connection) {
  if (!connection) return false;
  if (connection.kind === "reference") return true;
  if (connection.kind === "group" || connection.kind === "select") return isWiringConnection(connection.value);
  if (connection.kind === "repeat") return isWiringConnection(connection.item);
  return connection.kind === "concat" && connection.items.every(isWiringConnection);
}

function isWritableConnection(connection) {
  if (!connection) return false;
  if (connection.kind === "reference") return !connection.literal;
  if (connection.kind === "group" || connection.kind === "select") return isWritableConnection(connection.value);
  return connection.kind === "concat" && connection.items.every(isWritableConnection);
}

function hasUnsupportedConnection(connection) {
  if (!connection) return false;
  if (connection.kind === "unsupported") return true;
  if (connection.kind === "group" || connection.kind === "select") return hasUnsupportedConnection(connection.value);
  if (connection.kind === "repeat") return hasUnsupportedConnection(connection.item);
  return connection.kind === "concat" && connection.items.some(hasUnsupportedConnection);
}

function isLiteralToken(value) {
  return /^(?:\d+)?'[sS]?[bBdDhHoO][0-9a-fA-FxXzZ?_]+$/.test(value) ||
    /^'[01xXzZ]$/.test(value) || /^-?\d+$/.test(value);
}

function parseRangeToken(module, token) {
  if (!token.value.endsWith("]")) warn(module, token, "unterminated-range", "Unterminated packed range");
  const match = token.value.match(/^\[(-?\d[\d_]*):(-?\d[\d_]*)\]$/);
  if (!match) return null;
  const msb = Number(match[1].replace(/_/g, ""));
  const lsb = Number(match[2].replace(/_/g, ""));
  if (!Number.isSafeInteger(msb) || !Number.isSafeInteger(lsb) || !Number.isSafeInteger(Math.abs(msb - lsb) + 1)) return null;
  return {
    msb,
    lsb,
    width: Math.abs(msb - lsb) + 1
  };
}

function parseRangeStructure(module, token) {
  const parsed = parseRangeExpression([token]);
  if (token.value.endsWith("]")) for (const diagnostic of parsed.diagnostics) appendModuleDiagnostic(module, { ...diagnostic, moduleName: module.name });
  return parsed.expression;
}

function appendParameterDefinitions(module, tokens) {
  if (!module.parameters) module.parameters = [];
  let inherited = { kind: "parameter", local: false };
  for (const item of splitTopLevel(tokens)) {
    if (!item.length) continue;
    let start = 0;
    if (!item[0].escaped && ["parameter", "localparam"].includes(item[0].value)) {
      inherited = { kind: item[0].value, local: item[0].value === "localparam" }; start++;
    }
    const equal = item.findIndex((token) => !token.escaped && token.value === "=");
    const declaration = item.slice(start, equal < 0 ? item.length : equal);
    const nameToken = declaration.at(-1);
    if (!nameToken || nameToken.kind !== "identifier" || nameToken.value.startsWith("[")) {
      warn(module, item[0], "parameter-declaration-invalid", "Parameter declaration has no usable name"); continue;
    }
    const qualifiers = declaration.slice(0, -1), metadata = { ...inherited };
    for (const token of qualifiers) {
      if (token.escaped) continue;
      if (token.value === "signed" || token.value === "unsigned") metadata.signed = token.value === "signed";
      else if (token.value.startsWith("[")) metadata.rangeExpression = parseRangeStructure(module, token);
      else metadata.type = token.value;
    }
    if (metadata.type === "integer" && metadata.signed === undefined) metadata.signed = true;
    inherited = metadata;
    const expressionTokens = equal < 0 ? [] : item.slice(equal + 1);
    const parsed = expressionTokens.length ? parseExpression(expressionTokens) : { expression: null, diagnostics: [] };
    for (const diagnostic of parsed.diagnostics) appendModuleDiagnostic(module, { ...diagnostic, moduleName: module.name, parameter: nameToken.value });
    module.parameters.push({ name: nameToken.value, displayName: nameToken.displayName || nameToken.value, ...metadata,
      expression: parsed.expression, ...(equal < 0 ? { required: true } : {}),
      span: { line: nameToken.line, column: nameToken.column } });
  }
}

function parseParameterOverrides(module, tokens) {
  const entries = []; let named = false, positional = false;
  for (const item of splitTopLevel(tokens)) {
    if (!item.length) { if (tokens.length) { positional = true; entries.push({ expression: null, useDefault: true }); } continue; }
    const isNamed = !item[0].escaped && item[0].value === ".";
    named ||= isNamed; positional ||= !isNamed;
    const nameToken = isNamed ? item[1] : null;
    const validNamed = isNamed && nameToken?.kind === "identifier" && item[2]?.value === "(" && item.at(-1)?.value === ")";
    if (isNamed && !validNamed) {
      warn(module, item[0], "parameter-override-invalid", "Malformed named parameter override");
      entries.push({ name: nameToken?.value || "", expression: { kind: "unsupported", text: tokensText(item) }, span: tokenSpan(item[0]) });
      continue;
    }
    const expressionTokens = validNamed ? item.slice(3, -1) : item;
    const parsed = expressionTokens.length ? parseExpression(expressionTokens) : { expression: null, diagnostics: [] };
    for (const diagnostic of parsed.diagnostics) appendModuleDiagnostic(module, { ...diagnostic, moduleName: module.name,
      ...(nameToken ? { parameter: nameToken.value } : {}) });
    entries.push({ ...(nameToken ? { name: nameToken.value, displayName: nameToken.displayName || nameToken.value } : {}),
      expression: parsed.expression, ...(!expressionTokens.length ? { useDefault: true } : {}), span: tokenSpan(item[0]) });
  }
  if (named && positional) warn(module, tokens[0], "parameter-override-mixed", "Named and positional overrides cannot be mixed");
  return { kind: named && positional ? "mixed" : named ? "named" : "positional", entries };
}

function splitTopLevel(tokens) {
  const items = []; let start = 0, depth = 0;
  for (let index = 0; index < tokens.length; index++) {
    const value = tokens[index].escaped ? null : tokens[index].value;
    if (value === "(" || value === "{") depth++;
    else if (value === ")" || value === "}") depth--;
    else if (value === "," && depth === 0) { items.push(tokens.slice(start, index)); start = index + 1; }
  }
  items.push(tokens.slice(start)); return items;
}

function tokenSpan(token) { return { line: token.line, column: token.column }; }
function tokensText(tokens) {
  return tokens.map((token, index) => {
    const previous = tokens[index - 1];
    const adjacent = previous?.line === token.line && previous.column + previous.raw.length === token.column;
    return (index > 0 && !adjacent ? " " : "") + token.raw;
  }).join("");
}

function warn(module, token, code, message) {
  const span = { line: token.line, column: token.column };
  appendModuleDiagnostic(module, { severity: "warning", code, moduleName: module.name, message, ...span, span });
}

function appendModuleDiagnostic(module, diagnostic) {
  if (module.diagnostics.length < MAXIMUM_PARSER_DIAGNOSTICS - 1) module.diagnostics.push(diagnostic);
  else if (module.diagnostics.length === MAXIMUM_PARSER_DIAGNOSTICS - 1) module.diagnostics.push({
    code: "parser-diagnostic-limit", severity: "warning", moduleName: module.name, partial: true, truncated: true,
    message: "Additional parser diagnostics were truncated", ...(diagnostic.span ? { span: diagnostic.span } : {})
  });
}

function declareSignal(module, token, direction, range, rangeExpression = null, signed = false) {
  const entity = direction
    ? ensurePort(module, token.value, token.displayName, direction, range)
    : ensureNet(module, token.value, token.displayName, "wire", range);
  entity.span = entity.span || { line: token.line, column: token.column };
  entity.signed = signed;
  if (rangeExpression) entity.rangeExpression = rangeExpression;
  if (direction) {
    const net = ensureNet(module, token.value);
    net.signed = signed;
    if (rangeExpression) net.rangeExpression = rangeExpression;
  }
  if (token.escaped) {
    entity.escaped = true;
    if (direction) ensureNet(module, token.value).escaped = true;
  }
  if (range && !isExpandableRange(range.msb, range.lsb)) {
    appendModuleDiagnostic(module, vectorRangeDiagnostic(module.name, token.value, range.msb, range.lsb,
      { line: token.line, column: token.column }));
  } else if (!range && rangeExpression?.kind === "range" &&
    isIntegerSyntax(rangeExpression.left) && isIntegerSyntax(rangeExpression.right)) {
    appendModuleDiagnostic(module, { code: "vector-width-limit", severity: "warning", moduleName: module.name, net: token.value,
      reason: "unsafe-vector-range", message: "Packed range bounds exceed safe integer arithmetic", span: tokenSpan(token), ...tokenSpan(token) });
  }
}

function isIntegerSyntax(expression) {
  return expression?.kind === "literal" && /^\d[\d_]*$/.test(expression.text) || expression?.kind === "unary" &&
    expression.operator === "-" && expression.value.kind === "literal" && /^\d[\d_]*$/.test(expression.value.text);
}

function bindModuleAttributeComments(module, scoped) {
  if (!scoped.length) return;
  const portByName = new Map(module.ports.map((port) => [port.name, port]));
  const netByName = new Map(module.nets.map((net) => [net.name, net]));
  const cellByInstance = new Map(module.cells.map((cell) => [cell.instance, cell]));

  for (const comment of scoped) {
    const t = comment.target;
    if (comment.targetKind === "module") {
      if (t.targetName === module.name || t.displayName === module.displayName) {
        addEntityAttributes(module, comment.entries);
      }
      continue;
    }

    if (comment.targetKind === "port") {
      const port = portByName.get(t.targetName) ||
        (t.baseName ? portByName.get(t.baseName) : null) ||
        (t.bitBaseName ? portByName.get(t.bitBaseName) : null) ||
        (t.rangeFallbackBase ? portByName.get(t.rangeFallbackBase) : null);
      if (port) {
        const entries = t.isBitTarget && port.name !== t.targetName
          ? comment.entries.map((entry) => ({ ...entry, bitTarget: t.targetName }))
          : comment.entries;
        addEntityAttributes(port, entries);
      }
      continue;
    }

    if (comment.targetKind === "net") {
      const net = netByName.get(t.targetName) ||
        (t.baseName ? netByName.get(t.baseName) : null) ||
        (t.bitBaseName ? netByName.get(t.bitBaseName) : null) ||
        (t.rangeFallbackBase ? netByName.get(t.rangeFallbackBase) : null);
      if (net) {
        const entries = t.isBitTarget && net.name !== t.targetName
          ? comment.entries.map((entry) => ({ ...entry, bitTarget: t.targetName }))
          : comment.entries;
        addEntityAttributes(net, entries);
      } else if (!t.isBitTarget && (t.baseName || t.bitBaseName)) {
        const base = t.baseName || t.bitBaseName;
        for (const candidate of module.nets) {
          if (candidate.name.startsWith(`${base}[`)) {
            addEntityAttributes(candidate, comment.entries);
          }
        }
      }
      continue;
    }

    if (comment.targetKind === "instance") {
      const cell = cellByInstance.get(t.targetName);
      if (cell) {
        addEntityAttributes(cell, comment.entries);
      }
    }
  }
}
