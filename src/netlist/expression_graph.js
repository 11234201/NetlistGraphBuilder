import { LIBERTY_LIMITS } from "../contracts/liberty.js";
import { analyzeExpressionSemantics } from "../infer/expression_semantics.js";
import { getPinConnectionStructure, getStructuralReference } from "./connection_resolver.js";
import { isWritableSignalSequence } from "./connection_sequences.js";
import { makeSignalLiteral } from "./signal_literal.js";

export const EXPRESSION_GRAPH_LIMITS = Object.freeze({ maximumOperators: 20000, maximumSourceText: 1000 });
export const EXPRESSION_GRAPH_VERSION = 5;

export function expressionCellSemantics(cell) {
  const pinDirections = Object.fromEntries(cell.expressionOperator.ports.map((port) => [port.name,
    { direction: port.direction, role: port.role, source: "expression" }]));
  return { kind: { kind: "operator", source: "expression" }, pinDirections, diagnostics: [] };
}

export function lowerGraphExpressions(module, { resolver, resolveInput, maximumOperators = EXPRESSION_GRAPH_LIMITS.maximumOperators }) {
  if (!Number.isSafeInteger(maximumOperators) || maximumOperators < 1 || maximumOperators > EXPRESSION_GRAPH_LIMITS.maximumOperators) {
    throw Object.assign(new TypeError("Invalid expression operator budget"), { code: "expression-graph-limit-invalid" });
  }
  if (!module.unsupportedAssigns?.length && !module.cells.some((cell) => cell.pins.some(isExpressionPin))) return null;
  const generatedCells = [], generatedNets = [], generatedAssigns = [], diagnostics = [];
  const siteCounts = new Map(), recovered = new Set(), sourceGroups = new Map(), usedFingerprints = new Map();
  let activeGroup = null, sourceNames;
  const readNames = () => sourceNames ??= readSourceExpressionNames(module);
  const report = (owner, entry) => {
    if (diagnostics.length >= LIBERTY_LIMITS.maxDiagnostics) return;
    diagnostics.push({ severity: "warning", partial: true, moduleName: module.name, operation: "netlist.expressions.resolve",
      ...entry, span: entry.span || owner.span, ...(owner.instance ? { instance: owner.instance, pin: owner.pin } : {}) });
  };

  const alwaysGroups = new Map(), registersByCell = new Map(), instanceCells = [];
  for (const assign of module.unsupportedAssigns || []) {
    if (assign.alwaysSource?.groupId) collectGroup(assign.alwaysSource).assignments.push(assign);
    else lowerAssignment(assign);
  }
  for (const cell of module.cells) {
    const source = cell.expressionOperator?.source;
    if (source?.kind === "always" && source.groupId) collectGroup(source).registers.push(cell);
    else instanceCells.push(cell);
  }
  // Keep derived registers provisional until every data and control pin from
  // their process fits the same operator budget as the combinational outputs.
  for (const [, group] of [...alwaysGroups].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) {
    const { source, operatorCount, assignments, registers } = group;
    if (operatorCount + generatedCells.length > maximumOperators) {
      reportGroup(source, { code: "always-lowering-budget", reason: "expression-operator-budget",
        message: "Procedural block exceeds the remaining expression operator budget" });
      continue;
    }
    const checkpoint = { cells: generatedCells.length, nets: generatedNets.length, assigns: generatedAssigns.length,
      diagnostics: diagnostics.length, identities: new Map(), fingerprints: [], recovered: [] };
    activeGroup = checkpoint;
    const prepared = [];
    let complete = false, threw = false;
    try {
      complete = assignments.every(lowerAssignment) && registers.every((cell) => {
        const lowered = lowerCell(cell, true);
        if (!lowered) return false;
        prepared.push(lowered);
        return true;
      });
      if (complete) registers.forEach((cell, index) => registersByCell.set(cell, prepared[index]));
    } catch (error) {
      threw = true;
      throw error;
    } finally {
      activeGroup = null;
      if (!complete) {
        generatedCells.length = checkpoint.cells; generatedNets.length = checkpoint.nets; generatedAssigns.length = checkpoint.assigns;
        for (const [key, previous] of checkpoint.identities) {
          if (previous.count === undefined) siteCounts.delete(key); else siteCounts.set(key, previous.count);
          if (!previous.sources) sourceGroups.delete(key);
          else { previous.sources.length = previous.length; sourceGroups.set(key, previous.sources); }
        }
        for (const [hash, normalized] of checkpoint.fingerprints.reverse()) {
          const matches = usedFingerprints.get(hash); matches.delete(normalized); if (!matches.size) usedFingerprints.delete(hash);
        }
        for (const key of checkpoint.recovered) recovered.delete(key);
        const issues = diagnostics.splice(checkpoint.diagnostics);
        if (!threw) {
          const budgetFailure = issues.some(({ code }) => code === "expression-graph-budget-or-boundary");
          reportGroup(source, { code: budgetFailure ? "always-lowering-budget" : "always-unsupported-statement",
            reason: issues[0]?.reason || issues[0]?.code || "expression-lowering-incomplete",
            diagnosticCodes: issues.slice(0, 8).map(({ code }) => code), message: "Procedural expression group could not be committed" });
        }
      }
    }
  }

  function collectGroup(source) {
    const { groupId, operatorCount } = source;
    if (!alwaysGroups.has(groupId)) alwaysGroups.set(groupId, { assignments: [], registers: [], source, operatorCount: 0 });
    const group = alwaysGroups.get(groupId);
    group.operatorCount += Number.isSafeInteger(operatorCount) && operatorCount >= 0 ? operatorCount : Infinity;
    return group;
  }

  function reportGroup(source, entry) {
    const { target, span, ownerSpan, groupId } = source;
    report(source, { operation: "netlist.always.resolve", groupId, rolledBack: true,
      target, span: ownerSpan || span, ownerSpan, ...entry });
  }

  function lowerAssignment(assign) {
    const lhs = resolver.getExpressionSequence(assign.lhsConnection);
    if (!isWritableSignalSequence(lhs) || !lhs.width || lhs.reason) {
      report(assign, { code: "expression-lvalue-unresolved", message: "Assignment target could not be resolved as writable" });
      return false;
    }
    const owner = { kind: "assign", span: assign.span, text: assign.syntax?.rhs, label: assign.syntax?.lhs || "assign",
      identity: assign.alwaysSource?.groupId ? ["always", assign.alwaysSource.structuralId, targetIdentity(lhs)] : ["assign", targetIdentity(lhs)],
      connectionWidth: lhs.width, targetRange: lhs.range, alwaysSource: assign.alwaysSource,
      resultTarget: lhs.kind === "reference" ? { rootName: lhs.rootName, rootDisplayName: lhs.rootDisplayName,
        left: lhs.left, right: lhs.right, width: lhs.width } : null };
    const lowered = lower(owner, assign.rhsConnection);
    if (!lowered) return false;
    const rhs = lowered.connection;
    rememberRecovered(diagnosticKey("unsupported-assign-expression", assign.span));
    generatedAssigns.push({ lhs: owner.label, lhsDisplayName: owner.label, rhs: rhs.name || owner.text,
      lhsConnection: assign.lhsConnection, rhsConnection: rhs, span: assign.span, expressionWiring: true });
    return true;
  }

  const cells = instanceCells.map((cell) => lowerCell(cell));
  for (const cell of module.cells) if (registersByCell.has(cell)) cells.push(registersByCell.get(cell));
  for (const [group, sources] of sourceGroups) if (siteCounts.get(group) > 1) {
    for (const source of sources) source.ambiguousOccurrence = true;
  }
  const named = nameExpressionNets([...cells, ...generatedCells], generatedNets, generatedAssigns, readNames);
  return {
    module: { ...module, cells: named.cells, nets: [...module.nets, ...named.nets],
      assigns: [...module.assigns, ...named.assigns] },
    diagnostics: [...module.diagnostics.filter(({ code, span }) => !recovered.has(diagnosticKey(code, span))), ...diagnostics]
  };

  function lowerCell(cell, atomic = false) {
    if (!cell.pins.some(isExpressionPin)) return cell;
    const pins = [];
    for (const pin of cell.pins) {
      if (!isExpressionPin(pin)) { pins.push(pin); continue; }
      const lowered = lowerPin(cell, pin);
      if (!lowered && atomic) return null;
      pins.push(lowered || pin);
    }
    return { ...cell, pins };
  }

  function lowerPin(cell, pin) {
    const { direction, connectionWidth } = resolveInput(cell, pin);
    const owner = { kind: "instance-pin", instance: cell.instance, pin: pin.pin, span: pin.span || cell.span,
      text: pin.connection.text, label: `${cell.instanceDisplayName || cell.instance}.${pin.pinDisplayName || pin.pin}`,
      identity: ["pin", cell.instance, pin.pin], connectionWidth,
      alwaysSource: cell.expressionOperator?.source?.kind === "always" ? cell.expressionOperator.source : undefined };
    if (direction !== "input") {
      report(owner, { code: direction === "output" || direction === "inout" ? "invalid-output-connection" : "expression-pin-direction-unknown",
        message: direction === "output" || direction === "inout" ? "Output connection requires a writable signal" : "Expression pin direction is unresolved" });
      return null;
    }
    const lowered = lower(owner, pin.connection);
    if (!lowered) return null;
    const replacement = resizeInput(owner, lowered);
    rememberRecovered(diagnosticKey("unsupported-pin-expression", pin.span));
    return { ...pin, net: replacement.name || null, netDisplayName: replacement.displayName || null,
      connection: replacement, sourceExpression: pin.connection, expressionConnection: lowered.info };
  }

  function lower(owner, connection) {
    const expression = connection?.expression || connection;
    if (!expression) return null;
    const analyzed = analyzeExpressionSemantics(expression, {
      connectionWidth: owner.connectionWidth,
      resolveReference: resolver.getExpressionSequence,
      resolveLiteral: ({ text, span }) => makeSignalLiteral(text.replace(/\s/g, ""), span),
      evaluateConstant: (syntax) => resolver.parameterEnvironment.evaluate(syntax).value
    });
    for (const entry of analyzed.diagnostics) report(owner, entry);
    if (!analyzed.root || analyzed.widthStatus !== "known") return null;
    const fingerprint = getFingerprint(expression);
    const group = JSON.stringify([owner.identity, fingerprint]);
    if (activeGroup && !activeGroup.identities.has(group)) activeGroup.identities.set(group,
      { count: siteCounts.get(group), sources: sourceGroups.get(group), length: sourceGroups.get(group)?.length });
    const slot = siteCounts.get(group) || 0;
    siteCounts.set(group, slot + 1);
    const site = JSON.stringify([owner.identity, fingerprint, slot]);
    const sourceText = createExpressionSourceReader(expression);
    const cells = [], nets = [], assigns = [];
    const result = lowerNode(analyzed.root);
    if (!result) {
      report(owner, { code: "expression-graph-budget-or-boundary", message: "Expression could not be represented in the connection graph" });
      return null;
    }
    // Groups pass through the same reference. A nested, sliced or resized
    // result must keep its own identity rather than inherit the destination.
    const last = cells.at(-1);
    if (owner.kind === "assign" && owner.resultTarget && last?.pins.at(-1).connection === result &&
        last.expressionOperator.evaluationWidth === owner.connectionWidth) {
      const { source } = last.expressionOperator;
      source.directAssignment = true;
      source.resultTarget = owner.resultTarget;
      if (owner.targetRange) source.targetRange = owner.targetRange;
    }
    generatedCells.push(...cells);
    generatedNets.push(...nets);
    generatedAssigns.push(...assigns);
    if (!sourceGroups.has(group)) sourceGroups.set(group, []);
    for (const cell of cells) sourceGroups.get(group).push(cell.expressionOperator.source);
    return { connection: result, info: expressionWidths(analyzed.root), site };

    function lowerNode(node) {
      if (node.kind === "reference") {
        const original = node.reference;
        const literal = resolver.getNamedLogicLiteral(original);
        if (literal) return { kind: "literal", text: literal.name, span: node.span, profileSource: literal.profileSource };
        if (original.escapedRoot && !original.rootDisplayName && !original.selector) {
          return { ...original, rootDisplayName: original.displayName };
        }
        return original;
      }
      if (node.kind === "literal") return { kind: "literal", text: node.literalSyntax.text.replace(/\s/g, ""), span: node.span };
      const children = node.children.map(({ role, node: item }) => ({ role, node: item, connection: lowerNode(item) }));
      if (children.some((item) => !item.connection)) return null;
      if (node.kind === "wiring") {
        if (node.wiringKind === "assignment-context") return lowerAssignmentContext(node, children[0].connection);
        return lowerWiring(node, children);
      }
      if (node.kind !== "operator" || cells.length + generatedCells.length >= maximumOperators) return null;
      const key = `${site}/${node.path}`;
      const { prefix } = readNames();
      const instance = `${prefix}/node/${key}`;
      const name = `${prefix}/net/${key}`;
      const output = expressionNetReference(name, node.span);
      const width = node.evaluationWidth;
      if (!Number.isSafeInteger(width) || width < 1) return null;
      const inputPins = children.map(({ role, connection }) => ({ pin: role, pinDisplayName: role, connection,
        ...(connection.name ? { net: connection.name, netDisplayName: connection.displayName } : {}) }));
      const pins = [...inputPins, { pin: "Y", pinDisplayName: "Y", net: output.name, netDisplayName: output.displayName, connection: output }];
      const ports = children.map(({ role, node: operand }) => ({ ...expressionWidths(operand), name: role, direction: "input",
        role: role === "S" ? "select" : (["SHL", "SHR", "SSHL", "SSHR"].includes(node.family) && role === "B") ? "shift" : "data" }));
      ports.push({ ...expressionWidths(node), name: "Y", direction: "output", role: "result" });
      const source = { ...(owner.alwaysSource ? { kind: "always", alwaysKind: owner.alwaysSource.alwaysKind } : { kind: owner.kind }),
        target: owner.label, instance: owner.instance, pin: owner.pin,
        structuralId: key, syntaxPath: node.path, span: node.span, ownerSpan: owner.alwaysSource?.ownerSpan || owner.span,
        text: owner.text?.slice(0, EXPRESSION_GRAPH_LIMITS.maximumSourceText), expressionText: sourceText(node.path) };
      const operatorInfo = { ...expressionWidths(node), family: node.family, op: node.family.toLowerCase(), symbol: node.operator,
        origin: "expression", provenance: "rtl", semanticSource: "expression", interfaceStatus: "verified", semanticConfidence: "language-defined", cellClass: "operator",
        semanticProfileId: "verilog.integral-expression.v1", ports, source, diagnostics: [] };
      cells.push({ type: node.family, typeDisplayName: node.family, instance, instanceDisplayName: owner.label,
        pins, span: node.span, expressionOperator: operatorInfo, declarationOccurrence: source });
      nets.push({ name, displayName: output.displayName, declaredKind: "wire", signed: node.evaluationSigned, expressionResult: true,
        ...(width > 1 ? { range: { msb: width - 1, lsb: 0, width } } : {}) });
      return output;
    }

    function lowerAssignmentContext(node, rhs) {
      const width = node.selfWidth, name = `${readNames().prefix}/context/${site}/${node.path}`;
      const span = node.span, target = expressionNetReference(name, span), displayName = target.displayName;
      nets.push({ name, displayName, declaredKind: "wire", signed: node.signed, expressionResult: true,
        ...(width > 1 ? { range: { msb: width - 1, lsb: 0, width } } : {}) });
      assigns.push({ lhs: name, lhsDisplayName: displayName, rhs: rhs.name || owner.text,
        lhsConnection: target, rhsConnection: rhs, span, expressionWiring: true });
      return target;
    }
  }

  function resizeInput(owner, { connection, info, site }) {
    const width = owner.connectionWidth;
    if (!Number.isSafeInteger(width) || width === info.evaluationWidth) return connection;
    const name = `${readNames().prefix}/input/${site}`;
    const target = expressionNetReference(name, owner.span);
    generatedNets.push({ name, displayName: target.displayName, declaredKind: "wire", signed: info.evaluationSigned, expressionResult: true,
      ...(width > 1 ? { range: { msb: width - 1, lsb: 0, width } } : {}) });
    generatedAssigns.push({ lhs: name, lhsDisplayName: target.displayName, rhs: connection.name || owner.text,
      lhsConnection: target, rhsConnection: connection, span: owner.span, expressionWiring: true, inputConversion: true });
    return target;
  }

  function getFingerprint(expression) {
    const normalized = JSON.stringify(expression, (key, value) => ["span", "displayName", "rootDisplayName"].includes(key) ? undefined : value);
    const hash = structuralHash(normalized);
    let matches = usedFingerprints.get(hash);
    if (!matches) { matches = new Map(); usedFingerprints.set(hash, matches); }
    if (!matches.has(normalized)) {
      matches.set(normalized, matches.size);
      activeGroup?.fingerprints.push([hash, normalized]);
    }
    const collision = matches.get(normalized);
    return collision ? `${hash}+${collision}` : hash;
  }

  function rememberRecovered(key) {
    if (!recovered.has(key)) activeGroup?.recovered.push(key);
    recovered.add(key);
  }
}

function isExpressionPin(pin) { return pin.connection?.kind === "unsupported" && Boolean(pin.connection.expression); }

function lowerWiring(node, children) {
  const value = children[0]?.connection;
  switch (node.wiringKind) {
    case "group": return value;
    case "cast": return { kind: "cast", value, signed: node.signed, span: node.span };
    case "concat": return { kind: "concat", items: children.map((item) => item.connection), span: node.span };
    case "repeat": return { kind: "repeat", count: node.repeatCount, item: value, span: node.span };
    case "select": return value && node.selection?.syntax ? { kind: "select", value, selector: node.selection.syntax, span: node.span } : null;
    default: return null;
  }
}

function expressionWidths({ selfWidth, evaluationWidth, connectionWidth, signed, evaluationSigned, widthStatus, conversions, span, syntaxKind }) {
  const signedSource = ({ reference: "declaration", literal: "literal spelling", cast: "explicit cast", select: "selection rule",
    concat: "concatenation rule", repeat: "replication rule" })[syntaxKind] || "Verilog operator rule";
  return { selfWidth, evaluationWidth, connectionWidth, actualWidth: selfWidth, signed, signedSource, evaluationSigned, widthStatus, conversions, span };
}

function expressionNetReference(name, span) {
  return { kind: "reference", name, rootName: name, displayName: name, rootDisplayName: name, span };
}

function nameExpressionNets(cells, nets, assigns, readNames) {
  if (!nets.length) return { cells, nets, assigns };
  const { occupied } = readNames();
  const names = new Map(), references = new WeakMap();
  let ordinal = 0;
  // Only presentation ordinals depend on this sorted structural identity set.
  // Canonical nets, expression ObjectRefs and source records stay unchanged.
  for (const name of nets.map(net => net.name).sort()) {
    let displayName;
    do { displayName = `n${(ordinal++).toString(36)}`; } while (occupied.has(displayName));
    occupied.add(displayName);
    names.set(name, displayName);
  }
  const rename = (connection) => {
    if (!connection || typeof connection !== "object") return connection;
    if (references.has(connection)) return references.get(connection);
    let result = connection;
    const displayName = names.get(connection.rootName || connection.name);
    if (displayName) result = { ...connection, displayName, rootDisplayName: displayName };
    else if (connection.kind === "concat") {
      const items = connection.items.map(rename);
      if (items.some((item, index) => item !== connection.items[index])) result = { ...connection, items };
    } else {
      const field = connection.kind === "repeat" ? "item" : ["select", "cast", "group"].includes(connection.kind) ? "value" : null;
      if (field && rename(connection[field]) !== connection[field]) result = { ...connection, [field]: rename(connection[field]) };
    }
    references.set(connection, result);
    return result;
  };
  return {
    nets: nets.map(net => ({ ...net, displayName: names.get(net.name) })),
    cells: cells.map(cell => {
      const pins = cell.pins.map(pin => {
        const connection = rename(pin.connection), displayName = names.get(pin.net);
        return connection !== pin.connection || displayName ? { ...pin, connection,
          ...(displayName ? { netDisplayName: displayName } : {}) } : pin;
      });
      return pins.some((pin, index) => pin !== cell.pins[index]) ? { ...cell, pins } : cell;
    }),
    assigns: assigns.map(assign => ({ ...assign, lhsConnection: rename(assign.lhsConnection), rhsConnection: rename(assign.rhsConnection),
      ...(names.has(assign.lhs) ? { lhsDisplayName: names.get(assign.lhs) } : {}) }))
  };
}

function readSourceExpressionNames(module) {
  const namespace = "@expression", occupied = new Set(), seen = new WeakSet(), pending = [];
  let suffixLength = 0;
  const reserve = name => {
    if (typeof name === "string" && /^n[0-9a-z]+$/.test(name)) occupied.add(name);
  };
  const reserveNamespace = name => {
    if (typeof name === "string" && name.startsWith(namespace)) {
      suffixLength = Math.max(suffixLength, /^_*\//.exec(name.slice(namespace.length))?.[0].length || 0);
    }
  };
  for (const declarations of [module.nets, module.ports]) for (const net of declarations) {
    reserveNamespace(net.name);
    reserve(net.name);
    reserve(net.displayName);
  }
  for (const cell of module.cells) {
    reserveNamespace(cell.instance);
    for (const pin of cell.pins) scan(getPinConnectionStructure(pin));
  }
  for (const assignments of [module.assigns, module.unsupportedAssigns || []]) for (const assign of assignments) {
    scan(assign.lhsConnection || getStructuralReference({ name: assign.lhs, displayName: assign.lhsDisplayName }));
    scan(assign.rhsConnection || getStructuralReference({ name: assign.rhs, displayName: assign.rhsDisplayName }));
  }
  return { prefix: namespace + "_".repeat(suffixLength), occupied };

  // An expression can refer to an implicit net absent from the declarations,
  // even when a wider expression or pin cannot be lowered. Scan source
  // syntax directly without materializing selections or repetitions.
  function scan(root) {
    pending.push(root);
    while (pending.length) {
      const syntax = pending.pop();
      if (!syntax || typeof syntax !== "object" || seen.has(syntax)) continue;
      seen.add(syntax);
      switch (syntax.kind || "reference") {
        case "reference": {
          if (syntax.literal) break;
          const ref = syntax.rootName === undefined ? getStructuralReference(syntax) : syntax;
          reserveNamespace(ref.rootName || ref.name);
          for (const name of [ref.rootName, ref.rootDisplayName, ref.name, ref.displayName]) reserve(name);
          break;
        }
        case "binary": pending.push(syntax.left, syntax.right); break;
        case "ternary": pending.push(syntax.condition, syntax.thenValue, syntax.elseValue); break;
        case "unary":
        case "cast":
        case "group":
        case "select":
        case "assignment-context": pending.push(syntax.value); break;
        case "repeat": pending.push(syntax.item); break;
        case "concat":
          for (const item of syntax.items || []) pending.push(item);
          break;
        case "call":
          for (const arg of syntax.args || []) pending.push(arg);
          break;
        case "unsupported": pending.push(syntax.expression); break;
      }
    }
  }
}

// Inspector also needs the original selection/concatenation, before it was
// projected into individual connection slots.
export function describePinConnection(pin) {
  const syntax = pin.connection || pin.reference;
  return (syntax && createExpressionSourceReader(syntax)("root").trimEnd()) || pin.netDisplayName || pin.net || "";
}

// Reuse source ASTs and memoized, bounded text; never parse labels back into syntax.
function createExpressionSourceReader(expression) {
  const cache = new WeakMap(), maximumText = EXPRESSION_GRAPH_LIMITS.maximumSourceText;
  const read = (node) => {
    if (!node || typeof node !== "object") return String(node ?? "");
    if (cache.has(node)) return cache.get(node);
    let text;
    switch (node.kind) {
      case "reference":
        text = Array.isArray(node.path) && node.path.some(part => part.escaped)
          ? node.path.map(part => part.escaped ? `\\${part.name} ` : part.name).join(".")
          : node.displayName || node.rootDisplayName || node.name || node.rootName;
        if (node.escapedRoot && !text.endsWith(" ")) text += " ";
        break;
      case "literal": text = node.text; break;
      case "unary": text = `${node.operator}${operand(node.value)}`; break;
      case "binary": text = `${operand(node.left)} ${node.operator} ${operand(node.right)}`; break;
      case "ternary": text = `${operand(node.condition)} ? ${read(node.thenValue)} : ${read(node.elseValue)}`; break;
      case "group": text = `(${read(node.value)})`; break;
      case "cast": text = `$${node.signed ? "signed" : "unsigned"}(${read(node.value)})`; break;
      case "concat": text = `{${readItems(node.items)}}`; break;
      case "repeat": text = `{${read(node.count)}${read(node.item)}}`; break;
      case "assignment-context": text = read(node.value); break;
      case "select": text = `${operand(node.value)}${selector(node.selector)}`; break;
      default: text = node.text || "";
    }
    if (node.kind === "reference" && node.selector) {
      const root = node.rootDisplayName || node.rootName || text;
      text = root + (node.escapedRoot ? " " : "") + selector(node.selector);
    }
    text = String(text || "");
    if (text.length > maximumText) text = text.slice(0, maximumText - 1) + "…";
    cache.set(node, text);
    return text;
  };
  const operand = (node) => {
    let syntax = node;
    while (syntax?.kind === "assignment-context") syntax = syntax.value;
    const text = read(node);
    // Procedural lowering can create operator children without source groups.
    // Keep their AST grouping explicit instead of owning another precedence table.
    return ["unary", "binary", "ternary"].includes(syntax?.kind) ? `(${text})` : text;
  };
  const selector = (selection) => selection.kind === "bit" ? `[${read(selection.index)}]`
    : selection.kind === "range" ? `[${read(selection.left)}:${read(selection.right)}]`
      : `[${read(selection.start)} ${selection.direction} ${read(selection.width)}]`;
  const readItems = (items) => {
    let text = "";
    for (const item of items) {
      text += (text ? ", " : "") + read(item);
      if (text.length > maximumText) break;
    }
    return text;
  };
  return (path) => {
    let syntax = expression;
    for (const key of path.split(".").slice(1)) syntax = syntax?.[key];
    return read(syntax);
  };
}

function targetIdentity(sequence) {
  return sequence.kind === "reference" ? [sequence.rootName, sequence.left, sequence.right, sequence.scalar]
    : sequence.items.map(targetIdentity);
}

function diagnosticKey(code, span) { return JSON.stringify([code, span?.line ?? null, span?.column ?? null]); }

function structuralHash(text) {
  let left = 0x811c9dc5, right = 0x9e3779b9;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    left = Math.imul(left ^ code, 0x01000193);
    right = Math.imul(right ^ code, 0x85ebca6b);
  }
  return `${(left >>> 0).toString(36)}-${(right >>> 0).toString(36)}`;
}
