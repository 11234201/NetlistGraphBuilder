import { LIBERTY_LIMITS } from "../contracts/liberty.js";
import { analyzeExpressionSemantics } from "../infer/expression_semantics.js";
import { isWritableSignalSequence } from "./connection_sequences.js";
import { makeSignalLiteral } from "./signal_literal.js";

const MAXIMUM_EXPRESSION_OPERATORS = 20000;

export function expressionCellSemantics(cell) {
  const pinDirections = Object.fromEntries(cell.expressionOperator.ports.map((port) => [port.name,
    { direction: port.direction, role: port.role, source: "expression" }]));
  return { kind: { kind: "operator", source: "expression" }, pinDirections, diagnostics: [] };
}

export function lowerGraphExpressions(module, { resolver, resolveInput }) {
  if (!module.unsupportedAssigns?.length && !module.cells.some((cell) => cell.pins.some(isExpressionPin))) return null;
  const generatedCells = [], generatedNets = [], generatedAssigns = [], diagnostics = [];
  const siteCounts = new Map(), recovered = new Set(), sourceGroups = new Map(), usedFingerprints = new Map();
  const prefix = expressionPrefix([...module.nets, ...module.ports].map(({ name }) => name)
    .concat(module.cells.map(({ instance }) => instance)));
  const report = (owner, entry) => {
    if (diagnostics.length >= LIBERTY_LIMITS.maxDiagnostics) return;
    diagnostics.push({ severity: "warning", partial: true, moduleName: module.name, operation: "netlist.expressions.resolve",
      ...entry, span: entry.span || owner.span, ...(owner.instance ? { instance: owner.instance, pin: owner.pin } : {}) });
  };

  for (const assign of module.unsupportedAssigns || []) {
    const lhs = resolver.getExpressionSequence(assign.lhsConnection);
    if (!isWritableSignalSequence(lhs) || !lhs.width || lhs.reason) {
      report(assign, { code: "expression-lvalue-unresolved", message: "Assignment target could not be resolved as writable" });
      continue;
    }
    const owner = { kind: "assign", span: assign.span, text: assign.syntax?.rhs, label: assign.syntax?.lhs || "assign",
      identity: ["assign", targetIdentity(lhs)], connectionWidth: lhs.width, alwaysSource: assign.alwaysSource };
    const lowered = lower(owner, assign.rhsConnection);
    if (!lowered) continue;
    const rhs = lowered.connection;
    recovered.add(diagnosticKey("unsupported-assign-expression", assign.span));
    generatedAssigns.push({ lhs: owner.label, lhsDisplayName: owner.label, rhs: rhs.name || owner.text,
      lhsConnection: assign.lhsConnection, rhsConnection: rhs, span: assign.span, expressionWiring: true });
  }

  const cells = module.cells.map((cell) => {
    if (!cell.pins.some(isExpressionPin)) return cell;
    return { ...cell, pins: cell.pins.map((pin) => {
      if (!isExpressionPin(pin)) return pin;
      const { direction, connectionWidth } = resolveInput(cell, pin);
      const owner = { kind: "instance-pin", instance: cell.instance, pin: pin.pin, span: pin.span || cell.span,
        text: pin.connection.text, label: `${cell.instanceDisplayName || cell.instance}.${pin.pinDisplayName || pin.pin}`,
        identity: ["pin", cell.instance, pin.pin], connectionWidth,
        alwaysSource: cell.expressionOperator?.source?.kind === "always" ? cell.expressionOperator.source : undefined };
      if (direction !== "input") {
        report(owner, { code: direction === "output" || direction === "inout" ? "invalid-output-connection" : "expression-pin-direction-unknown",
          message: direction === "output" || direction === "inout" ? "Output connection requires a writable signal" : "Expression pin direction is unresolved" });
        return pin;
      }
      const lowered = lower(owner, pin.connection);
      if (!lowered) return pin;
      const replacement = resizeInput(owner, lowered);
      recovered.add(diagnosticKey("unsupported-pin-expression", pin.span));
      return { ...pin, net: replacement.name || null, netDisplayName: replacement.displayName || null,
        connection: replacement, sourceExpression: pin.connection, expressionConnection: lowered.info };
    }) };
  });
  for (const [group, sources] of sourceGroups) if (siteCounts.get(group) > 1) {
    for (const source of sources) source.ambiguousOccurrence = true;
  }
  return {
    module: { ...module, cells: [...cells, ...generatedCells], nets: [...module.nets, ...generatedNets],
      assigns: [...module.assigns, ...generatedAssigns] },
    diagnostics: [...module.diagnostics.filter(({ code, span }) => !recovered.has(diagnosticKey(code, span))), ...diagnostics]
  };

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
    const slot = siteCounts.get(group) || 0;
    siteCounts.set(group, slot + 1);
    const site = JSON.stringify([owner.identity, fingerprint, slot]);
    const cells = [], nets = [];
    const result = lowerNode(analyzed.root);
    if (!result) {
      report(owner, { code: "expression-graph-budget-or-boundary", message: "Expression could not be represented in the connection graph" });
      return null;
    }
    generatedCells.push(...cells);
    generatedNets.push(...nets);
    if (!sourceGroups.has(group)) sourceGroups.set(group, []);
    for (const cell of cells) sourceGroups.get(group).push(cell.expressionOperator.source);
    return { connection: result, info: expressionWidths(analyzed.root), site };

    function lowerNode(node) {
      if (node.kind === "reference") {
        const original = node.reference;
        const literal = resolver.getNamedLogicLiteral(original);
        return literal ? { kind: "literal", text: literal.name, span: node.span, profileSource: literal.profileSource } : original;
      }
      if (node.kind === "literal") return { kind: "literal", text: node.literalSyntax.text.replace(/\s/g, ""), span: node.span };
      const children = node.children.map(({ role, node: item }) => ({ role, node: item, connection: lowerNode(item) }));
      if (children.some((item) => !item.connection)) return null;
      if (node.kind === "wiring") return lowerWiring(node, children);
      if (node.kind !== "operator" || cells.length + generatedCells.length >= MAXIMUM_EXPRESSION_OPERATORS) return null;
      const key = `${site}/${node.path}`;
      const instance = `${prefix}/node/${key}`;
      const name = `${prefix}/net/${key}`;
      const output = { kind: "reference", name, rootName: name, displayName: `${owner.label} ${node.operator}`,
        span: node.span };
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
        text: owner.text?.slice(0, 1000) };
      const operatorInfo = { ...expressionWidths(node), family: node.family, op: node.family.toLowerCase(), symbol: node.operator,
        origin: "expression", provenance: "rtl", semanticSource: "expression", interfaceStatus: "verified", semanticConfidence: "language-defined", cellClass: "operator",
        semanticProfileId: "verilog.integral-expression.v1", ports, source, diagnostics: [] };
      cells.push({ type: node.family, typeDisplayName: node.family, instance, instanceDisplayName: owner.label,
        pins, span: node.span, expressionOperator: operatorInfo, declarationOccurrence: source });
      nets.push({ name, displayName: output.displayName, declaredKind: "wire", signed: node.evaluationSigned,
        ...(width > 1 ? { range: { msb: width - 1, lsb: 0, width } } : {}) });
      return output;
    }
  }

  function resizeInput(owner, { connection, info, site }) {
    const width = owner.connectionWidth;
    if (!Number.isSafeInteger(width) || width === info.evaluationWidth) return connection;
    const name = `${prefix}/input/${site}`;
    const target = { kind: "reference", name, rootName: name, displayName: `${owner.label} connection`, span: owner.span };
    generatedNets.push({ name, displayName: target.displayName, declaredKind: "wire", signed: info.evaluationSigned,
      ...(width > 1 ? { range: { msb: width - 1, lsb: 0, width } } : {}) });
    generatedAssigns.push({ lhs: name, lhsDisplayName: target.displayName, rhs: connection.name || owner.text,
      lhsConnection: target, rhsConnection: connection, span: owner.span, expressionWiring: true });
    return target;
  }

  function getFingerprint(expression) {
    const normalized = JSON.stringify(expression, (key, value) => ["span", "displayName", "rootDisplayName"].includes(key) ? undefined : value);
    const hash = structuralHash(normalized);
    let matches = usedFingerprints.get(hash);
    if (!matches) { matches = new Map(); usedFingerprints.set(hash, matches); }
    if (!matches.has(normalized)) matches.set(normalized, matches.size);
    const collision = matches.get(normalized);
    return collision ? `${hash}+${collision}` : hash;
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

function targetIdentity(sequence) {
  return sequence.kind === "reference" ? [sequence.rootName, sequence.left, sequence.right, sequence.scalar]
    : sequence.items.map(targetIdentity);
}

function diagnosticKey(code, span) { return JSON.stringify([code, span?.line ?? null, span?.column ?? null]); }

function expressionPrefix(names) {
  const root = "@expression";
  let suffixLength = 0;
  for (const name of names) if (name?.startsWith(root)) suffixLength = Math.max(suffixLength,
    /^_*\//.exec(name.slice(root.length))?.[0].length || 0);
  return root + "_".repeat(suffixLength);
}

function structuralHash(text) {
  let left = 0x811c9dc5, right = 0x9e3779b9;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    left = Math.imul(left ^ code, 0x01000193);
    right = Math.imul(right ^ code, 0x85ebca6b);
  }
  return `${(left >>> 0).toString(36)}-${(right >>> 0).toString(36)}`;
}
