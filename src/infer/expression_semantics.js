// Pure expression typing. The caller supplies reference/literal/constant facts;
// this module never parses source, reads a netlist, or chooses graph geometry.
export const EXPRESSION_SEMANTICS_VERSION = 1;
const binaryFamilies = Object.freeze({ "+": "ADD", "-": "SUB", "*": "MUL", "/": "DIV", "%": "MOD", "**": "POW",
  "<<": "SHL", ">>": "SHR", "<<<": "SSHL", ">>>": "SSHR", "<": "LT", "<=": "LE", ">": "GT", ">=": "GE",
  "==": "EQ", "!=": "NE", "===": "EQX", "!==": "NEX", "&": "AND", "|": "OR", "^": "XOR", "~^": "XNOR", "^~": "XNOR",
  "&&": "LOGIC_AND", "||": "LOGIC_OR" });
const unaryFamilies = Object.freeze({ "+": "POS", "-": "NEG", "~": "NOT", "!": "LOGIC_NOT", "&": "REDUCE_AND", "~&": "REDUCE_NAND",
  "|": "REDUCE_OR", "~|": "REDUCE_NOR", "^": "REDUCE_XOR", "~^": "REDUCE_XNOR", "^~": "REDUCE_XNOR" });
const compareFamilies = new Set(["LT", "LE", "GT", "GE", "EQ", "NE", "EQX", "NEX"]);
const logicalFamilies = new Set(["LOGIC_AND", "LOGIC_OR", "LOGIC_NOT"]);
const shiftFamilies = new Set(["SHL", "SHR", "SSHL", "SSHR"]);

export function analyzeExpressionSemantics(expression, options = {}) {
  const maximumDepth = limit(options.maximumDepth, 128), maximumNodes = limit(options.maximumNodes, 100000);
  const diagnostics = [], diagnosticKeys = new Set();
  let nodeCount = 0;
  const report = (code, reason, node, path, detail = {}) => {
    const key = JSON.stringify([code, reason, path]);
    if (diagnosticKeys.has(key) || diagnostics.length >= 200) return;
    diagnosticKeys.add(key);
    diagnostics.push({ code, severity: "warning", operation: "netlist.expression.analyze", partial: true, reason, path,
      ...(node?.span ? { span: { ...node.span } } : {}), ...detail });
  };
  const constant = (syntax) => {
    if (Number.isSafeInteger(syntax)) return syntax;
    const result = options.evaluateConstant?.(syntax);
    return Number.isSafeInteger(result) ? result : result?.status === "known" && Number.isSafeInteger(result.value) ? result.value : null;
  };
  const unknown = (node, path, reason, conflict = false) => {
    report(conflict ? "expression-type-conflict" : "width-unknown", reason, node, path);
    return { kind: "unsupported", syntaxKind: node?.kind || "missing", source: node, path, selfWidth: null, signed: null,
      widthStatus: conflict ? "conflict" : "unknown", children: [], mode: "boundary" };
  };
  const factWidth = (facts, node, path, literal = false) => {
    if (facts?.reason) report(literal && facts.reason === "unsupported-literal-width" ? facts.reason : "width-unknown", facts.reason, node, path);
    if (facts?.width === null || facts?.width === undefined) { if (!facts?.reason) report("width-unknown", "missing-width-evidence", node, path); return null; }
    if (!Number.isSafeInteger(facts.width) || facts.width < 1) { report("expression-type-conflict", "invalid-width-evidence", node, path); return null; }
    return facts.width;
  };
  const infer = (syntax, path = "root", depth = 0) => {
    if (++nodeCount > maximumNodes || depth > maximumDepth) return unknown(syntax, path, "expression-analysis-budget");
    if (!syntax || typeof syntax !== "object") return unknown(syntax, path, "missing-expression");
    if (syntax.kind === "unsupported" && syntax.expression && syntax.expression.kind !== "unsupported") return infer(syntax.expression, path, depth + 1);
    if (syntax.kind === "reference" && syntax.selector && !syntax.literal) {
      const { selector, selectorExpression, ...base } = syntax;
      return infer({ kind: "select", value: { ...base, name: syntax.rootName || syntax.name, displayName: syntax.rootDisplayName || syntax.rootName || syntax.name },
        selector: selectorExpression || selector, span: syntax.span }, path, depth + 1);
    }
    const node = { kind: "wiring", syntaxKind: syntax.kind, source: syntax, path, selfWidth: null, signed: null,
      widthStatus: "known", children: [], mode: "boundary" };
    const child = (role, value, suffix) => {
      const item = infer(value, path + suffix, depth + 1); node.children.push({ role, node: item }); return item;
    };
    if (syntax.kind === "reference" && !syntax.literal) {
      const facts = options.resolveReference?.(syntax);
      node.kind = "reference"; node.mode = "context"; node.selfWidth = factWidth(facts, syntax, path);
      if (facts?.width !== null && facts?.width !== undefined && node.selfWidth === null) node.widthStatus = "conflict";
      node.signed = typeof facts?.signed === "boolean" ? facts.signed : null;
      node.facts = referenceFacts(facts);
    } else if (syntax.kind === "literal" || syntax.literal) {
      const literalSyntax = syntax.kind === "literal" ? syntax : { kind: "literal", text: syntax.name, span: syntax.span };
      const facts = options.resolveLiteral?.(literalSyntax);
      node.kind = "literal"; node.mode = "context"; node.selfWidth = factWidth(facts, syntax, path, true);
      if (facts?.width !== null && facts?.width !== undefined && node.selfWidth === null) node.widthStatus = "conflict";
      node.signed = typeof facts?.signed === "boolean" ? facts.signed : null;
      node.facts = literalFacts(facts); node.literalSyntax = literalSyntax;
    } else if (syntax.kind === "group") {
      const value = child("item", syntax.value, ".value"); node.mode = "transparent";
      node.selfWidth = value.selfWidth; node.signed = value.signed; node.wiringKind = "group";
    } else if (syntax.kind === "assignment-context") {
      child("item", syntax.value, ".value");
      if (!Number.isSafeInteger(syntax.width) || syntax.width < 1) return unknown(syntax, path, "invalid-assignment-width", true);
      node.wiringKind = "assignment-context"; node.mode = "assignment";
      node.selfWidth = syntax.width; node.signed = false;
    } else if (syntax.kind === "cast") {
      const value = child("item", syntax.value, ".value"); node.wiringKind = "cast";
      node.selfWidth = value.selfWidth; node.signed = typeof syntax.signed === "boolean" ? syntax.signed : null;
    } else if (syntax.kind === "select") {
      const value = child("item", syntax.value, ".value"), selector = syntax.selector || {};
      node.wiringKind = "select"; node.signed = false;
      let left, right;
      if (selector.kind === "bit") { left = right = constant(selector.index); node.selfWidth = 1; }
      else if (selector.kind === "range") { left = constant(selector.left); right = constant(selector.right); }
      else if (selector.kind === "indexed-range") {
        const start = constant(selector.start), width = constant(selector.width);
        if (start !== null && width !== null && width > 0) {
          const ascending = value.facts?.range ? value.facts.range.msb < value.facts.range.lsb : false;
          const low = selector.direction === "+:" ? start : start - width + 1, high = low + width - 1;
          left = ascending ? low : high; right = ascending ? high : low;
        }
      }
      node.selection = { kind: selector.kind, left: left ?? null, right: right ?? null, syntax: selector };
      if (left === null || right === null || left === undefined || right === undefined) {
        node.widthStatus = "unknown"; report("width-unknown", "selection-not-constant", syntax, path);
      } else {
        const width = Math.abs(left - right) + 1;
        if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right) || !Number.isSafeInteger(width)) return unknown(syntax, path, "unsafe-selection-width", true);
        node.selfWidth = width;
        const range = value.facts?.range || (value.selfWidth !== null ? { msb: value.selfWidth - 1, lsb: 0 } : null);
        if (range && (Math.min(left, right) < Math.min(range.msb, range.lsb) || Math.max(left, right) > Math.max(range.msb, range.lsb) ||
          width > 1 && (left < right) !== (range.msb < range.lsb))) {
          node.widthStatus = "conflict"; report("expression-type-conflict", "selection-outside-declaration", syntax, path, { left, right });
        }
      }
    } else if (syntax.kind === "concat") {
      node.wiringKind = "concat"; node.signed = false; node.selfWidth = 0;
      for (let index = 0; index < (syntax.items || []).length; index++) {
        if (nodeCount >= maximumNodes) { node.selfWidth = null; report("width-unknown", "expression-analysis-budget", syntax, path); break; }
        const value = child(String(index), syntax.items[index], `.items.${index}`);
        const previousWidth = node.selfWidth;
        node.selfWidth = addWidths(previousWidth, value.selfWidth);
        if (previousWidth !== null && value.selfWidth !== null && node.selfWidth === null) {
          node.widthStatus = "conflict"; report("expression-type-conflict", "concat-width-overflow", syntax, path);
        }
      }
    } else if (syntax.kind === "repeat") {
      const value = child("item", syntax.item, ".item"); node.wiringKind = "repeat"; node.signed = false;
      node.repeatCount = constant(syntax.count);
      if (node.repeatCount === null) report("width-unknown", "repeat-count-unresolved", syntax.count, path);
      else if (node.repeatCount < 1) { node.widthStatus = "conflict"; report("expression-type-conflict", "repeat-count-invalid", syntax.count, path); }
      else if (value.selfWidth !== null) {
        const width = value.selfWidth * node.repeatCount;
        if (Number.isSafeInteger(width)) node.selfWidth = width;
        else { node.widthStatus = "conflict"; report("expression-type-conflict", "repeat-width-overflow", syntax, path); }
      }
    } else if (syntax.kind === "unary" && unaryFamilies[syntax.operator]) {
      const value = child("A", syntax.value, ".value");
      node.kind = "operator"; node.family = unaryFamilies[syntax.operator]; node.operator = syntax.operator;
      if (node.family.startsWith("REDUCE_") || logicalFamilies.has(node.family)) { node.selfWidth = 1; node.signed = false; node.mode = "logical"; }
      else { node.selfWidth = value.selfWidth; node.signed = value.signed; node.mode = "context"; }
    } else if (syntax.kind === "binary" && binaryFamilies[syntax.operator]) {
      const left = child("A", syntax.left, ".left"), right = child("B", syntax.right, ".right");
      node.kind = "operator"; node.family = binaryFamilies[syntax.operator]; node.operator = syntax.operator;
      if (compareFamilies.has(node.family) || logicalFamilies.has(node.family)) {
        node.selfWidth = 1; node.signed = false; node.mode = compareFamilies.has(node.family) ? "comparison" : "logical";
      } else if (shiftFamilies.has(node.family) || node.family === "POW") {
        node.selfWidth = left.selfWidth; node.signed = left.signed; node.mode = "left-context";
      } else { node.selfWidth = maxWidths(left.selfWidth, right.selfWidth); node.signed = commonSigned(left.signed, right.signed); node.mode = "context"; }
    } else if (syntax.kind === "ternary") {
      child("S", syntax.condition, ".condition"); const left = child("T", syntax.thenValue, ".thenValue"), right = child("F", syntax.elseValue, ".elseValue");
      node.kind = "operator"; node.family = "MUX"; node.operator = "?:"; node.mode = "ternary";
      node.selfWidth = maxWidths(left.selfWidth, right.selfWidth); node.signed = commonSigned(left.signed, right.signed);
    } else return unknown(syntax, path, syntax.kind === "call" ? "expression-call-unsupported" : "expression-syntax-unsupported");
    if (node.selfWidth === null) node.widthStatus = combineStatus(node.widthStatus, "unknown");
    else if (!Number.isSafeInteger(node.selfWidth) || node.selfWidth < 1) { node.selfWidth = null; node.widthStatus = "conflict"; report("expression-type-conflict", "invalid-expression-width", syntax, path); }
    for (const item of node.children) node.widthStatus = combineStatus(node.widthStatus, item.node.widthStatus);
    return node;
  };
  const build = (info, incomingWidth = null, incomingSigned = undefined, root = false) => {
    const context = info.mode === "context" || info.mode === "left-context" || info.mode === "ternary" || info.mode === "transparent";
    const evaluationWidth = info.selfWidth === null ? null : context && incomingWidth !== null ? Math.max(info.selfWidth, incomingWidth) : info.selfWidth;
    const evaluationSigned = context && incomingSigned !== undefined ? incomingSigned : info.signed;
    const result = { kind: info.kind, syntaxKind: info.syntaxKind, path: info.path,
      ...(info.source?.span ? { span: { ...info.source.span } } : {}),
      ...(info.family ? { family: info.family, operator: info.operator } : {}),
      ...(info.wiringKind ? { wiringKind: info.wiringKind } : {}),
      selfWidth: info.selfWidth, evaluationWidth, connectionWidth: incomingWidth,
      signed: info.signed, evaluationSigned, widthStatus: info.widthStatus, children: [], conversions: [] };
    if (info.kind === "reference") { result.reference = info.source; result.facts = info.facts; }
    if (info.kind === "literal") { result.literal = info.facts; result.literalSyntax = info.literalSyntax; }
    if (info.selection) result.selection = info.selection;
    if (info.repeatCount !== undefined) result.repeatCount = info.repeatCount;
    if (info.wiringKind === "repeat") result.countExpression = info.source.count;
    if (info.kind === "operator" && evaluationWidth !== info.selfWidth) result.contextApplied = true;
    if (["reference", "literal"].includes(info.kind)) {
      addConversion(result, "evaluation", info.selfWidth, evaluationWidth, info.signed, evaluationSigned, info.facts);
    }
    if (info.wiringKind === "cast") {
      const previousSigned = info.children[0]?.node.signed;
      if (previousSigned !== info.signed) result.conversions.push({ stage: "cast", kind: "reinterpret", fromWidth: info.selfWidth, toWidth: info.selfWidth,
        fromSigned: previousSigned, toSigned: info.signed });
    }
    addConversion(result, "connection", evaluationWidth, incomingWidth, evaluationSigned,
      root || incomingSigned === undefined ? evaluationSigned : incomingSigned, info.facts);
    let childWidth, childSigned;
    if (info.mode === "comparison") {
      childWidth = maxWidths(info.children[0].node.selfWidth, info.children[1].node.selfWidth);
      childSigned = commonSigned(info.children[0].node.signed, info.children[1].node.signed);
    } else if (["context", "left-context", "transparent", "ternary"].includes(info.mode)) { childWidth = evaluationWidth; childSigned = evaluationSigned; }
    else if (info.mode === "assignment") childWidth = info.selfWidth;
    for (const item of info.children) {
      const selfDetermined = info.mode === "logical" || info.mode === "boundary" || info.mode === "left-context" && item.role === "B" || info.mode === "ternary" && item.role === "S";
      result.children.push({ role: item.role, node: build(item.node, selfDetermined ? item.node.selfWidth : childWidth ?? item.node.selfWidth,
        selfDetermined ? undefined : childSigned) });
    }
    return result;
  };
  let connectionWidth = options.connectionWidth ?? null, invalidConnection = false;
  if (connectionWidth !== null && (!Number.isSafeInteger(connectionWidth) || connectionWidth < 1)) {
    report("expression-type-conflict", "invalid-connection-width", expression, "root"); connectionWidth = null; invalidConnection = true;
  }
  const root = build(infer(expression), connectionWidth, undefined, true);
  if (invalidConnection) root.widthStatus = "conflict";
  return { root, diagnostics, widthStatus: root.widthStatus, selfWidth: root.selfWidth, evaluationWidth: root.evaluationWidth,
    connectionWidth: root.connectionWidth, signed: root.signed };
}

function addConversion(node, stage, fromWidth, toWidth, fromSigned, toSigned, literal) {
  if (fromWidth === null || toWidth === null || fromWidth === undefined || toWidth === undefined) return;
  let kind = null, bit;
  if (fromWidth > toWidth) kind = "truncate";
  else if (fromWidth < toWidth) {
    if (literal?.contextFill || literal?.extensionBit === "x" || literal?.extensionBit === "z") { kind = "fill"; bit = literal.extensionBit || literal.fillBit; }
    else kind = toSigned === true ? "sign-extend" : toSigned === false ? "zero-extend" : "extension-unknown";
  } else if (fromSigned !== null && toSigned !== null && fromSigned !== toSigned) kind = "reinterpret";
  if (kind) node.conversions.push({ stage, kind, fromWidth, toWidth, fromSigned, toSigned, ...(bit ? { bit } : {}) });
}

function referenceFacts(facts) {
  return { width: facts?.width ?? null, signed: typeof facts?.signed === "boolean" ? facts.signed : null,
    ...(facts?.range ? { range: { ...facts.range } } : {}), ...(facts?.constant ? { constant: true } : {}),
    ...(facts?.profileId ? { profileId: facts.profileId } : {}) };
}

function literalFacts(facts) {
  if (!facts) return { width: null, signed: null };
  const result = {};
  for (const key of ["name", "displayName", "width", "signed", "declaredWidth", "radix", "digits", "fillBit", "extensionBit", "contextFill", "fourState", "reason"]) {
    if (facts[key] !== undefined) result[key] = facts[key];
  }
  if (result.fourState === undefined) result.fourState = /[xz?]/i.test(String(result.digits || result.fillBit || ""));
  return result;
}

function commonSigned(left, right) { return left === false || right === false ? false : left === true && right === true ? true : null; }
function maxWidths(left, right) { return left === null || right === null ? null : Math.max(left, right); }
function addWidths(left, right) { const result = left === null || right === null ? null : left + right; return Number.isSafeInteger(result) ? result : null; }
function combineStatus(left, right) { return left === "conflict" || right === "conflict" ? "conflict" : left === "unknown" || right === "unknown" ? "unknown" : "known"; }
function limit(value, fallback) { return Number.isFinite(Number(value)) ? Math.max(1, Math.min(fallback, Math.trunc(Number(value)))) : fallback; }
