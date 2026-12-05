// Bounded integral constant evaluation over parser AST, never Verilog text.
// Intermediate values stay BigInt locally; public results are safe integers
// and plain metadata, suitable for Worker transfer and diagnostic snapshots.
const maximumSafeInteger = BigInt(Number.MAX_SAFE_INTEGER);
const logical = new Set(["&&", "||", "==", "!=", "===", "!==", "<", "<=", ">", ">="]);
const reductions = new Set(["&", "~&", "|", "~|", "^", "~^", "^~"]);

export function evaluateConstantExpression(expression, scope = new Map(), options = {}) {
  const budget = options.budget || createBudget(options), shapes = new WeakMap();
  const step = (node, depth) => {
    if (++budget.steps > budget.maximumSteps) abort("parameter-evaluation-budget", "Constant evaluation step budget exceeded", node);
    if (depth > budget.maximumDepth) abort("parameter-evaluation-depth", "Constant evaluation nesting budget exceeded", node);
  };
  const guarded = (node, callback) => {
    budget.activeFrames = (budget.activeFrames || 0) + 1;
    try {
      if (budget.activeFrames > budget.maximumDepth) abort("parameter-evaluation-depth", "Combined parameter/expression nesting budget exceeded", node);
      return callback();
    } finally { budget.activeFrames--; }
  };
  const lookup = (node) => {
    if (node.path?.length > 1) abort("parameter-hierarchy-unsupported", "Hierarchical parameter lookup requires an explicit elaboration scope", node);
    const name = node.rootName || node.name;
    const result = typeof scope === "function" ? scope(name) : typeof scope?.resolve === "function" ? scope.resolve(name)
      : scope instanceof Map ? scope.get(name) : Object.hasOwn(scope || {}, name) ? scope[name] : undefined;
    if (result === undefined || result === null) abort("parameter-reference-unknown", "Unknown constant reference", node, { parameter: name });
    if (typeof result === "number") return numberValue(result, 32, true, node);
    if (result.status !== "known") abort(result.diagnostics?.[0]?.code || "parameter-reference-unknown",
      "Referenced parameter is unresolved", node, { parameter: name });
    return { ...numberValue(result.value, result.width || 32, result.signed !== false, node),
      ...(result.range ? { range: result.range } : {}) };
  };
  const shape = (node, depth = 0) => guarded(node, () => {
    if (!node || typeof node !== "object") abort("parameter-expression-invalid", "Expected structural expression AST", node);
    if (shapes.has(node)) return shapes.get(node);
    step(node, depth); let result;
    if (node.kind === "literal") result = literalType(node);
    else if (node.kind === "reference") result = lookup(node);
    else if (node.kind === "group") result = shape(node.value, depth + 1);
    else if (node.kind === "cast") result = { ...shape(node.value, depth + 1), signed: node.signed };
    else if (node.kind === "unary") result = node.operator === "!" || reductions.has(node.operator)
      ? { width: 1, signed: false } : shape(node.value, depth + 1);
    else if (node.kind === "binary") {
      if (logical.has(node.operator)) result = { width: 1, signed: false };
      else {
        const left = shape(node.left, depth + 1), right = shape(node.right, depth + 1);
        result = ["<<", ">>", "<<<", ">>>", "**"].includes(node.operator) ? left
          : { width: Math.max(left.width, right.width), signed: left.signed && right.signed };
      }
    } else if (node.kind === "ternary") {
      const left = shape(node.thenValue, depth + 1), right = shape(node.elseValue, depth + 1);
      result = { width: Math.max(left.width, right.width), signed: left.signed && right.signed };
    } else if (node.kind === "concat") {
      result = { width: (node.items || []).reduce((sum, item) => checkedWidth(sum + shape(item, depth + 1).width, node), 0), signed: false };
    } else if (node.kind === "repeat") {
      const count = evaluate(node.count, depth + 1).value;
      if (count < 0n) abort("parameter-repeat-invalid", "Replication count must be nonnegative", node.count);
      result = { width: checkedWidth(Number(count) * shape(node.item, depth + 1).width, node), signed: false };
    } else if (node.kind === "select") {
      const selector = node.selector;
      if (selector.kind === "bit") result = { width: 1, signed: false };
      else if (selector.kind === "range") result = { width: checkedWidth(Math.abs(Number(evaluate(selector.left, depth + 1).value - evaluate(selector.right, depth + 1).value)) + 1, node), signed: false };
      else result = { width: checkedWidth(Number(evaluate(selector.width, depth + 1).value), node), signed: false };
    } else if (node.kind === "call" && node.name === "$clog2" && node.args?.length === 1) result = { width: 32, signed: true };
    else abort("parameter-expression-unsupported", "Unsupported constant expression", node);
    checkedWidth(result.width, node, true); shapes.set(node, result); return result;
  });
  const evaluate = (node, depth = 0, contextWidth = null, contextSigned = undefined) => guarded(node, () => {
    step(node, depth); const type = shape(node, depth), width = Math.max(type.width, contextWidth || 0);
    if (node.kind === "literal") {
      const value = literal(node);
      if (String(node.text).replace(/[\s_]/g, "") === "'1") {
        return integral(mask(width, node), width, contextSigned ?? type.signed, node);
      }
      return convert(value, width, contextSigned ?? type.signed, node);
    }
    if (node.kind === "reference") {
      const source = lookup(node);
      return { ...convert(source, width, contextSigned ?? type.signed, node),
        ...(source.range ? { range: source.range } : {}) };
    }
    if (node.kind === "group") return evaluate(node.value, depth + 1, contextWidth, contextSigned);
    if (node.kind === "cast") return convert(evaluate(node.value, depth + 1), type.width, node.signed, node);
    if (node.kind === "unary") {
      const value = evaluate(node.value, depth + 1, node.operator === "!" || reductions.has(node.operator) ? null : width,
        node.operator === "!" || reductions.has(node.operator) ? undefined : contextSigned ?? type.signed);
      let raw;
      if (node.operator === "+") raw = value.value;
      else if (node.operator === "-") raw = -value.value;
      else if (node.operator === "!") return integral(value.value === 0n ? 1n : 0n, 1, false, node);
      else if (node.operator === "~") raw = ~value.value;
      else if (reductions.has(node.operator)) {
        const bits = unsigned(value, node); let bit;
        if (["&", "~&"].includes(node.operator)) bit = bits === mask(value.width, node);
        else if (["|", "~|"].includes(node.operator)) bit = bits !== 0n;
        else { let remaining = bits, parity = false; while (remaining) { step(node, depth); parity = !parity; remaining &= remaining - 1n; } bit = parity; }
        if (["~&", "~|", "~^", "^~"].includes(node.operator)) bit = !bit;
        return integral(bit ? 1n : 0n, 1, false, node);
      } else abort("parameter-expression-unsupported", "Unsupported unary constant operator", node);
      return integral(raw, width, contextSigned ?? type.signed, node);
    }
    if (node.kind === "binary") {
      const operator = node.operator;
      if (operator === "&&" || operator === "||") {
        const left = evaluate(node.left, depth + 1);
        if (operator === "&&" && left.value === 0n || operator === "||" && left.value !== 0n) return integral(operator === "||" ? 1n : 0n, 1, false, node);
        return integral(evaluate(node.right, depth + 1).value !== 0n ? 1n : 0n, 1, false, node);
      }
      const leftShape = shape(node.left, depth + 1), rightShape = shape(node.right, depth + 1);
      const independentRight = ["<<", ">>", "<<<", ">>>", "**"].includes(operator);
      const operandWidth = logical.has(operator) ? Math.max(leftShape.width, rightShape.width) : width;
      const signed = !logical.has(operator) && contextSigned !== undefined ? contextSigned
        : independentRight ? leftShape.signed : leftShape.signed && rightShape.signed;
      const left = convert(evaluate(node.left, depth + 1, operandWidth, signed), operandWidth, signed, node.left);
      const right = independentRight ? evaluate(node.right, depth + 1)
        : convert(evaluate(node.right, depth + 1, operandWidth, signed), operandWidth, signed, node.right);
      const a = left.value, b = right.value; let raw;
      if (operator === "+") raw = a + b;
      else if (operator === "-") raw = a - b;
      else if (operator === "*") raw = a * b;
      else if (operator === "/" || operator === "%") {
        if (b === 0n) abort("parameter-division-by-zero", "Division or remainder by zero", node);
        raw = operator === "/" ? a / b : a % b;
      } else if (operator === "**") {
        if (b < 0n) abort("parameter-power-invalid", "Negative integer exponent is unsupported", node);
        let exponent = b, factor = a; raw = 1n;
        while (exponent) {
          step(node, depth);
          if (exponent & 1n) raw = integral(raw * factor, width, signed, node).value;
          exponent >>= 1n;
          if (exponent) factor = integral(factor * factor, width, signed, node).value;
        }
      } else if (["<<", ">>", "<<<", ">>>"].includes(operator)) {
        if (b < 0n) abort("parameter-shift-invalid", "Negative shift count is unsupported", node);
        if (operator === "<<" || operator === "<<<") {
          if (a !== 0n && b < BigInt(width) && b > 4096n) abort("parameter-bit-operation-budget", "Constant shift exceeds its bounded precision", node);
          raw = b >= BigInt(width) || a === 0n ? 0n : a << b;
        }
        else if (operator === ">>>" && signed) raw = a >> b;
        else raw = unsigned(left, node) >> b;
      } else if (operator === "&") raw = a & b;
      else if (operator === "|") raw = a | b;
      else if (operator === "^") raw = a ^ b;
      else if (operator === "~^" || operator === "^~") raw = ~(a ^ b);
      else if (["==", "==="].includes(operator)) raw = a === b ? 1n : 0n;
      else if (["!=", "!=="].includes(operator)) raw = a !== b ? 1n : 0n;
      else if (operator === "<") raw = a < b ? 1n : 0n;
      else if (operator === "<=") raw = a <= b ? 1n : 0n;
      else if (operator === ">") raw = a > b ? 1n : 0n;
      else if (operator === ">=") raw = a >= b ? 1n : 0n;
      else abort("parameter-expression-unsupported", "Unsupported binary constant operator", node);
      return integral(raw, logical.has(operator) ? 1 : width, logical.has(operator) ? false : signed, node);
    }
    if (node.kind === "ternary") {
      const branch = evaluate(node.condition, depth + 1).value !== 0n ? node.thenValue : node.elseValue;
      return convert(evaluate(branch, depth + 1, width, contextSigned ?? type.signed), width, contextSigned ?? type.signed, node);
    }
    if (node.kind === "concat") {
      let raw = 0n;
      for (const item of node.items || []) {
        const part = evaluate(item, depth + 1), bits = unsigned(part, item);
        if (raw !== 0n && part.width > 53) abort("parameter-integer-overflow", "Constant exceeds safe integer range", node);
        raw = (raw === 0n ? 0n : raw << BigInt(part.width)) | bits;
        ensureSafe(raw, node);
      }
      return integral(raw, type.width, false, node);
    }
    if (node.kind === "repeat") {
      const count = evaluate(node.count, depth + 1).value, item = evaluate(node.item, depth + 1), bits = unsigned(item, node.item);
      if (!count || !bits) return integral(0n, type.width, false, node);
      if (BigInt(item.width) * (count - 1n) + BigInt(bits.toString(2).length) > 53n) abort("parameter-integer-overflow", "Repeated constant exceeds safe integer range", node);
      let raw = 0n;
      for (let index = 0n; index < count; index++) { step(node, depth); raw = (raw << BigInt(item.width)) | bits; }
      return integral(raw, type.width, false, node);
    }
    if (node.kind === "select") {
      const source = evaluate(node.value, depth + 1), selector = node.selector;
      const range = source.range || { msb: source.width - 1, lsb: 0 };
      const ascending = range.msb < range.lsb;
      let left, right;
      if (selector.kind === "bit") left = right = Number(evaluate(selector.index, depth + 1).value);
      else if (selector.kind === "range") {
        left = Number(evaluate(selector.left, depth + 1).value);
        right = Number(evaluate(selector.right, depth + 1).value);
      } else {
        const start = Number(evaluate(selector.start, depth + 1).value);
        const end = selector.direction === "+:" ? start + type.width - 1 : start - type.width + 1;
        left = ascending ? Math.min(start, end) : Math.max(start, end);
        right = ascending ? Math.max(start, end) : Math.min(start, end);
      }
      const leftOffset = Math.abs(left - range.lsb), rightOffset = Math.abs(right - range.lsb);
      if (!Number.isSafeInteger(leftOffset) || !Number.isSafeInteger(rightOffset) ||
          leftOffset < rightOffset || leftOffset >= source.width || rightOffset >= source.width ||
          Math.min(left, right) < Math.min(range.msb, range.lsb) || Math.max(left, right) > Math.max(range.msb, range.lsb)) {
        abort("parameter-selection-invalid", "Constant selector is outside its packed range", node);
      }
      return integral((unsigned(source, node) >> BigInt(rightOffset)) & mask(type.width, node), type.width, false, node);
    }
    if (node.kind === "call" && node.name === "$clog2") {
      let value = evaluate(node.args[0], depth + 1).value;
      if (value < 0n) abort("parameter-clog2-invalid", "$clog2 requires a nonnegative value", node);
      let result = 0n; if (value > 1n) { value--; while (value) { step(node, depth); result++; value >>= 1n; } }
      return integral(result, 32, true, node);
    }
    abort("parameter-expression-unsupported", "Unsupported constant expression", node);
  });
  try {
    const result = evaluate(expression, 0, options.contextWidth || null, options.contextSigned);
    return { status: "known", value: Number(result.value), width: result.width, signed: result.signed, steps: budget.steps, diagnostics: [] };
  } catch (error) {
    if (!(error instanceof ConstantEvaluationFailure)) throw error;
    return { status: "unknown", value: null, steps: budget.steps, diagnostics: [{ code: error.code, severity: "warning", partial: true,
      operation: "netlist.parameters.evaluate", message: error.message, ...error.details,
      ...(error.span ? { span: error.span, line: error.span.line, column: error.span.column } : {}) }] };
  }
}

export function createParameterEnvironment(definitions = [], overrides = new Map(), options = {}) {
  const entries = Array.isArray(definitions) ? definitions : Object.entries(definitions).map(([name, expression]) => ({ name, expression }));
  const byName = new Map(), duplicate = new Set(), cache = new Map(), visiting = [], diagnostics = [], diagnosticKeys = new Set();
  const budget = createBudget(options);
  const record = (items, parameter) => {
    for (const diagnostic of items) {
      const value = { ...diagnostic, ...(parameter ? { parameter } : {}), ...(options.moduleName ? { moduleName: options.moduleName } : {}) };
      const key = JSON.stringify([value.code, value.parameter, value.message]);
      if (!diagnosticKeys.has(key) && diagnostics.length < 200) { diagnosticKeys.add(key); diagnostics.push(value); }
    }
  };
  const failure = (code, message, definition, details = {}) => ({ status: "unknown", value: null, diagnostics: [{ code, message,
    severity: "warning", partial: true, operation: "netlist.parameters.resolve", ...details,
    ...(definition?.span ? { span: definition.span, line: definition.span.line, column: definition.span.column } : {}) }] });
  for (const definition of entries) {
    if (byName.has(definition.name)) duplicate.add(definition.name);
    else byName.set(definition.name, definition);
  }
  const configurable = entries.filter((entry) => !entry.local && entry.kind !== "localparam");
  const supplied = overrides instanceof Map ? new Map(overrides) : Array.isArray(overrides)
    ? new Map(overrides.flatMap((value, index) => value === undefined ? [] : [[configurable[index]?.name || `#${index}`, value]]))
    : new Map(Object.entries(overrides || {}));
  for (const [name] of supplied) if (!byName.has(name)) record(failure("parameter-override-unknown", "Override names no declared parameter", null).diagnostics, name);
  const environment = {
    resolve(name) {
      if (cache.has(name)) return cache.get(name);
      const definition = byName.get(name);
      let declaredWidth = definition?.width || (definition?.type === "integer" ? 32 : null);
      let declaredRange = null;
      let declaredSigned = definition?.signed ?? (definition?.type === "integer" ? true : undefined);
      let result;
      if (!definition) result = failure("parameter-reference-unknown", "Unknown parameter reference", null);
      else if (duplicate.has(name)) result = failure("parameter-definition-conflict", "Duplicate parameter declarations", definition);
      else if (visiting.includes(name)) result = failure("parameter-cycle", "Cyclic parameter dependency", definition, { dependencyCycle: [...visiting.slice(visiting.indexOf(name)), name].slice(0, 16) });
      else if (visiting.length >= budget.maximumDepth) result = failure("parameter-dependency-depth", "Parameter dependency depth budget exceeded", definition);
      else if (supplied.has(name) && (definition.local || definition.kind === "localparam")) result = failure("parameter-local-override", "A localparam cannot be overridden", definition);
      else {
        visiting.push(name);
        try {
          if (definition.rangeExpression) {
            const range = environment.resolveRange(definition.rangeExpression);
            if (range.status !== "known") result = { status: "unknown", value: null, diagnostics: range.diagnostics };
            else { declaredRange = range.range; declaredWidth = declaredRange.width; declaredSigned ??= false; }
          }
          const overridden = supplied.has(name), value = overridden ? supplied.get(name) : definition.expression;
          const expression = typeof value === "number" ? { kind: "literal", text: String(value), span: definition.span } : value;
          if (!result) result = evaluateConstantExpression(expression, overridden ? options.overrideEnvironment || new Map() : environment,
            { ...options, budget, contextWidth: declaredWidth, contextSigned: declaredSigned });
        } finally { visiting.pop(); }
      }
      if (result.status === "known" && (declaredWidth || declaredSigned !== undefined)) {
        try {
          const typed = convert(numberValue(result.value, result.width, result.signed, definition), declaredWidth || result.width,
            declaredSigned ?? result.signed, definition);
          result = { ...result, value: Number(typed.value), width: typed.width, signed: typed.signed,
            ...(declaredRange ? { range: declaredRange } : {}) };
        } catch (error) {
          if (!(error instanceof ConstantEvaluationFailure)) throw error;
          result = failure(error.code, error.message, definition);
        }
      }
      if (!visiting.includes(name)) cache.set(name, result);
      record(result.diagnostics, name); return result;
    },
    evaluate(expression) {
      const result = evaluateConstantExpression(expression, environment, { ...options, budget }); record(result.diagnostics); return result;
    },
    resolveRange(left, right) {
      if (left?.kind === "range") { right = left.right; left = left.left; }
      const a = environment.evaluate(left), b = environment.evaluate(right);
      if (a.status !== "known" || b.status !== "known") return { status: "unknown", range: null, diagnostics: [...a.diagnostics, ...b.diagnostics] };
      const width = Math.abs(a.value - b.value) + 1;
      if (!Number.isSafeInteger(width)) {
        const result = failure("parameter-range-overflow", "Packed range width exceeds safe integer arithmetic", left);
        record(result.diagnostics); return { ...result, range: null };
      }
      return { status: "known", range: { msb: a.value, lsb: b.value, width, ascending: a.value < b.value }, diagnostics: [] };
    },
    resolveRepeatWidth(itemWidth, countExpression) {
      const count = environment.evaluate(countExpression);
      if (count.status !== "known") return { ...count, width: null };
      const width = itemWidth * count.value;
      if (count.value < 0 || !Number.isSafeInteger(itemWidth) || itemWidth < 0 || !Number.isSafeInteger(width)) {
        const result = failure("parameter-repeat-overflow", "Replication width is negative or exceeds safe integer arithmetic", countExpression);
        record(result.diagnostics); return { ...result, width: null };
      }
      return { status: "known", width, count: count.value, diagnostics: [] };
    },
    get diagnostics() { return diagnostics.toSorted((a, b) => JSON.stringify([a.parameter, a.code]).localeCompare(JSON.stringify([b.parameter, b.code]))); },
    get steps() { return budget.steps; }
  };
  return environment;
}

function literal(node) {
  const text = String(node.text || "").replace(/[\s_]/g, "");
  if (text.length > 4096) abort("parameter-literal-budget", "Constant literal digit budget exceeded", node);
  if (/^\d+$/.test(text)) {
    const value = BigInt(text); ensureSafe(value, node);
    return { value, width: Math.max(32, value.toString(2).length + 1), signed: true };
  }
  if (/^'[01]$/.test(text)) return { value: BigInt(text[1]), width: 1, signed: false };
  const match = text.match(/^(\d+)?'([sS])?([bBoOdDhH])([0-9a-fA-FxXzZ?]+)$/);
  if (!match) abort("parameter-literal-invalid", "Invalid integral constant literal", node);
  if (/[xz?]/i.test(match[4])) abort("parameter-four-state-unknown", "Four-state constant has no known integer value", node);
  const radix = match[3].toLowerCase(), digits = match[4];
  if (!({ b: /^[01]+$/, o: /^[0-7]+$/, d: /^\d+$/, h: /^[0-9a-f]+$/i }[radix]).test(digits)) abort("parameter-literal-invalid", "Literal digit does not match its radix", node);
  const value = BigInt((radix === "b" ? "0b" : radix === "o" ? "0o" : radix === "h" ? "0x" : "") + digits);
  const width = match[1] ? Number(match[1]) : Math.max(32, value.toString(2).length);
  return integral(value, checkedWidth(width, node), Boolean(match[2]), node);
}

function literalType(node) {
  const text = String(node.text || "").replace(/[\s_]/g, "");
  if (text.length > 4096) abort("parameter-literal-budget", "Constant literal digit budget exceeded", node);
  if (/^\d+$/.test(text)) return { width: Math.max(32, BigInt(text).toString(2).length + 1), signed: true };
  if (/^'[01xXzZ]$/.test(text)) return { width: 1, signed: false };
  const match = text.match(/^(\d+)?'([sS])?([bBoOdDhH])([0-9a-fA-FxXzZ?]+)$/);
  if (!match) abort("parameter-literal-invalid", "Invalid integral constant literal", node);
  const radix = match[3].toLowerCase(), patterns = { b: /^[01xz?]+$/i, o: /^[0-7xz?]+$/i, d: /^[0-9xz?]+$/i, h: /^[0-9a-fxz?]+$/i };
  if (!patterns[radix].test(match[4])) abort("parameter-literal-invalid", "Literal digit does not match its radix", node);
  const width = match[1] ? Number(match[1]) : Math.max(32, match[4].length * ({ b: 1, o: 3, h: 4 }[radix] || 4));
  return { width: checkedWidth(width, node), signed: Boolean(match[2]) };
}

function integral(value, width, signed, node) {
  checkedWidth(width, node, true);
  if (width === 0) return { value: 0n, width: 0, signed: false };
  if (width <= 4096) value = signed ? BigInt.asIntN(width, value) : BigInt.asUintN(width, value);
  else if (!signed && value < 0n) abort("parameter-integer-overflow", "Unsigned constant exceeds safe integer range", node);
  ensureSafe(value, node); return { value, width, signed };
}

function convert(value, width, signed, node) {
  // An unsigned expression zero-extends the original operand bits; changing
  // signedness after widening a negative operand would incorrectly sign-fill.
  const raw = !signed && value.signed && value.value < 0n ? unsigned(value, node) : value.value;
  return integral(raw, width, signed, node);
}

function unsigned(value, node) {
  if (value.value >= 0n) return value.value;
  return value.value & mask(value.width, node);
}

function mask(width, node) {
  if (width > 4096) abort("parameter-bit-operation-budget", "Constant bit operation exceeds its bounded precision", node);
  return (1n << BigInt(width)) - 1n;
}

function ensureSafe(value, node) {
  if (value > maximumSafeInteger || value < -maximumSafeInteger) abort("parameter-integer-overflow", "Constant exceeds safe integer range", node);
}

function checkedWidth(width, node, allowZero = false) {
  if (!Number.isSafeInteger(width) || width < (allowZero ? 0 : 1)) abort("parameter-width-invalid", "Constant width must be a bounded nonnegative integer", node);
  return width;
}

function numberValue(value, width, signed, node) {
  if (!Number.isSafeInteger(value)) abort("parameter-integer-overflow", "Referenced constant is not a safe integer", node);
  return { value: BigInt(value), width, signed };
}

function createBudget(options) {
  const limit = (value, fallback) => Number.isFinite(Number(value)) ? Math.max(1, Math.min(fallback, Math.trunc(Number(value)))) : fallback;
  return { steps: 0, maximumSteps: limit(options.maximumSteps, 10000), maximumDepth: limit(options.maximumDepth, 64) };
}

function abort(code, message, node, details = {}) { throw new ConstantEvaluationFailure(code, message, node?.span, details); }
class ConstantEvaluationFailure extends Error {
  constructor(code, message, span, details) { super(message); this.code = code; this.span = span; this.details = details; }
}
