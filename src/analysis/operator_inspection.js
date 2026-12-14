const provenanceLabels = new Map([
  ["gtech", "GTECH operator"], ["premapped", "Known pre-mapping operator"], ["gate", "Ordinary gate-level MUX"],
  ["rtl", "RTL expression"], ["candidate", "Unverified candidate"], ["operator-profile", "Interface-verified operator"]
]);

export function inspectOperatorOverview(operator) {
  return inspectOperatorEvidence(operator).overview;
}

export function inspectOperatorDetails(operator) {
  return inspectOperatorEvidence(operator).details;
}

// Identities are scoped to one operator. A property named "Source", two
// operands with the same cast, and repeated diagnostics are separate facts.
export function inspectOperatorEvidence(operator, summary = {}) {
  if (!operator) return { overview: [], details: [], additional: [] };
  const overview = [], facts = [];
  const shown = new Set();
  function headline(id, row) {
    shown.add(id);
    overview.push(row);
  }
  function detail(id, row, display = row) {
    facts.push({ id, row, display });
  }

  const expression = operator.origin === "expression";
  const resultConversions = new Map();
  function conversions(owner, subject, records, resultPin = false) {
    if (!records?.length) return;
    // Independent stages may add/remove a conversion on the result pin.
    // Match the occurrence within a stage, not the overall array offset.
    const counts = new Map();
    for (const conversion of records) {
      const { stage } = conversion;
      const index = counts.get(stage) || 0;
      counts.set(stage, index + 1);
      const slot = `${stage}/${index}`;
      if (owner === "result") resultConversions.set(slot, conversion);
      const mirrored = resultPin && sameConversion(conversion, resultConversions.get(slot));
      const id = `${mirrored ? "result" : owner}/${slot}`;
      const row = conversionRow(subject, conversion);
      if (!resultPin) headline(id, row);
      if (expression || owner !== "result") detail(id, row);
    }
  }

  const source = operator.source || {};
  const origin = operatorOrigin(operator);
  const label = ["Operator", operator.family && operator.family === operator.symbol ? operator.family : operatorLabel(operator)];
  const interfaceRow = ["Interface", operator.interfaceStatus || "unknown"];
  const widthStatus = ["Width status", operator.widthStatus || "unknown"];
  const diagnostics = operator.diagnostics || [];
  const expressionText = ["Expression", source.expressionText || source.text || "-"];
  const target = ["Target", source.target || "-"];
  const location = ["Source", describeSpan(source.span)];
  if (expression) {
    headline("expression", expressionText);
    headline("target", target);
    if (source.kind === "always") headline("origin", ["Origin", origin]);
    headline("type", ["Type", describeExpressionType(operator)]);
    if (!equalWidths(operator)) shown.add("widths");
    if (source.span?.line) headline("location", location);
  } else {
    headline("operator", label);
    if (origin) headline("origin", ["Origin", origin]);
  }
  if (operator.interfaceStatus !== "verified") headline("interface", interfaceRow);
  if (operator.widthStatus !== "known") headline("widthStatus", widthStatus);
  detail("operator", ["Operator", operatorLabel(operator)], label);
  detail("interface", interfaceRow);
  detail("confidence", ["Confidence", operator.semanticConfidence || "unverified"]);
  detail("profile", ["Profile", [operator.semanticProfileId, operator.profileSource].filter(Boolean).join(" · ") || "-"]);
  detail("widthStatus", widthStatus);
  if (origin) {
    const row = ["Operator origin", [origin, operator.semanticSource].filter(Boolean).join(" · ")];
    const sourceOnly = operator.semanticSource && operator.semanticSource !== summary.inferenceSource
      ? ["Semantic source", operator.semanticSource] : null;
    detail("originEvidence", row, shown.has("origin") ? sourceOnly : row);
  }
  if (expression) {
    detail("expression", expressionText);
    if (source.expressionText && source.text && source.expressionText !== source.text) detail("assignment", ["Assignment expression", source.text]);
    detail("target", target);
    detail("path", ["Expression path", source.syntaxPath || "-"]);
    detail("location", location);
    detail("widths", ["Widths", describeWidths(operator)]);
    const signedness = ["Signedness", describeSignedness(operator)];
    const signedSource = operator.signedSource ? ["Signedness source", operator.signedSource] : null;
    detail("signedness", signedness, operator.signed === operator.evaluationSigned ? signedness : signedSource);
    if (source.kind === "always" && source.ownerSpan) detail("process", ["Process source", describeSpan(source.ownerSpan)]);
  } else {
    if (operator.originalType === summary.originalType) shown.add("originalType");
    if (operator.originalType) detail("originalType", ["Original type", operator.originalType]);
    if (operator.span) detail("location", ["Source", describeSpan(operator.span)]);
    if (operator.match?.token) detail("match", ["Type match", [operator.match.token, operator.match.source].filter(Boolean).join(" · ")]);
  }
  conversions("result", "Result", operator.conversions);
  if (!expression && operator.reason) detail("reason", ["Reason", operator.reason]);
  for (const [name, evidence] of Object.entries(operator.properties || {})) {
    detail(`property/${name}`, [name, `${typeof evidence.value === "object" ? JSON.stringify(evidence.value) : String(evidence.value)} · ${evidence.source}`]);
  }
  for (const [portIndex, port] of (operator.ports || []).entries()) {
    const name = port.displayName || port.name;
    const information = [port.direction || "unknown direction", port.role, port.roleSource, port.directionSource].filter(Boolean);
    if (expression) information.push(describeWidths(port), describeSignedness(port));
    else information.push(`actual ${formatWidth(port.actualWidth)}`, `formal ${formatWidth(port.formalWidth)}`,
      `actual ${formatSigned(port.actualSigned)}`, `formal ${formatSigned(port.formalSigned)}`);
    detail(`pin/${portIndex}`, [`Pin ${name}`, information.join(" · ")]);
    const resultPin = expression && port.direction === "output" && port.role === "result";
    conversions(`pin/${portIndex}`, name, port.conversions, resultPin);
  }
  if (operator.reason && !diagnostics.length) headline("reason", ["Reason", operator.reason]);
  for (const [index, diagnostic] of diagnostics.entries()) {
    const message = describeDiagnostic(diagnostic);
    if (!index) {
      const more = diagnostics.length > 1 ? ` · ${diagnostics.length - 1} more in details` : "";
      headline("diagnostic/0", ["Diagnostic", message + more]);
    }
    detail(`diagnostic/${index}`, ["Diagnostic", message]);
  }
  return {
    overview,
    details: facts.map(fact => fact.row),
    additional: facts.filter(fact => fact.display && !shown.has(fact.id)).map(fact => fact.display)
  };
}

function operatorLabel(operator) {
  return [operator.family, operator.symbol].filter(Boolean).join(" · ") || "Unknown";
}

function operatorOrigin(operator) {
  return operator.source?.kind === "always" ? `RTL ${operator.source.alwaysKind || "always"}`
    : provenanceLabels.get(operator.provenance);
}

function describeDiagnostic({ code, reason, pin, span }) {
  return [code, reason, pin, span && describeSpan(span)].filter(Boolean).join(" · ");
}

function describeExpressionType(value) {
  const { selfWidth, signed, evaluationSigned } = value;
  const signedness = signed === evaluationSigned ? formatSigned(signed) : `${formatSigned(signed)} · evaluation ${formatSigned(evaluationSigned)}`;
  return equalWidths(value)
    ? `${formatWidth(selfWidth)} ${signedness}` : `${describeWidths(value)} · ${signedness}`;
}

function equalWidths({ selfWidth, evaluationWidth, connectionWidth }) {
  return selfWidth === evaluationWidth && evaluationWidth === connectionWidth;
}

function describeWidths(value) {
  return `self ${formatWidth(value.selfWidth)} · evaluation ${formatWidth(value.evaluationWidth)} · connection ${formatWidth(value.connectionWidth)}`;
}

function describeSignedness(value) {
  return [formatSigned(value.signed), value.signedSource, `evaluation ${formatSigned(value.evaluationSigned)}`].filter(Boolean).join(" · ");
}

function sameConversion(left, right) {
  // An expression's result pin normally shares the conversion record. A
  // serialized snapshot can instead contain a copy of that exact record.
  if (left === right) return true;
  if (!right) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) && left[key] === right[key]);
}

function conversionRow(subject, conversion) {
  return [`${subject} conversion`, [conversion.kind,
    `${formatWidth(conversion.fromWidth)} → ${formatWidth(conversion.toWidth)}`, conversion.reason].filter(Boolean).join(" · ")];
}

function describeSpan(span) {
  return span?.line ? `Line ${span.line}, column ${span.column || 1}` : "-";
}

function formatWidth(value) { return Number.isSafeInteger(value) && value > 0 ? `${value}-bit` : "unknown width"; }
function formatSigned(value) { return typeof value === "boolean" ? value ? "signed" : "unsigned" : "unknown signedness"; }
