const provenanceLabels = new Map([
  ["gtech", "GTECH operator"], ["premapped", "Known pre-mapping operator"], ["gate", "Ordinary gate-level MUX"],
  ["rtl", "RTL expression"], ["candidate", "Unverified candidate"], ["operator-profile", "Interface-verified operator"]
]);

export function inspectOperatorOverview(operator) {
  if (!operator) return [];
  const expression = operator.origin === "expression";
  const source = operator.source || {};
  const origin = operatorOrigin(operator);
  const rows = expression ? [
    ["Expression", source.expressionText || source.text || "-"],
    ["Target", source.target || "-"],
    ...(source.kind === "always" ? [["Origin", origin]] : []),
    ["Type", describeExpressionType(operator)],
    ...(source.span?.line ? [["Source", describeSpan(source.span)]] : [])
  ] : [
    ["Operator", operator.family && operator.family === operator.symbol ? operator.family : operatorLabel(operator)],
    ...(origin ? [["Origin", origin]] : [])
  ];
  if (operator.interfaceStatus !== "verified") rows.push(["Interface", operator.interfaceStatus || "unknown"]);
  if (operator.widthStatus !== "known") rows.push(["Width status", operator.widthStatus || "unknown"]);
  addConversions(rows, "Result", operator.conversions);
  for (const port of operator.ports || []) {
    // The expression's synthetic result pin carries the same conversions as the expression itself.
    if (expression && port.direction === "output" && port.role === "result") continue;
    addConversions(rows, port.displayName || port.name, port.conversions);
  }
  const diagnostics = operator.diagnostics || [];
  if (diagnostics.length) {
    const additional = diagnostics.length > 1 ? ` · ${diagnostics.length - 1} more in details` : "";
    rows.push(["Diagnostic", `${describeDiagnostic(diagnostics[0])}${additional}`]);
  } else if (operator.reason) rows.push(["Reason", operator.reason]);
  return rows;
}

export function inspectOperatorDetails(operator) {
  if (!operator) return [];
  const rows = [
    ["Operator", operatorLabel(operator)],
    ["Interface", operator.interfaceStatus || "unknown"],
    ["Confidence", operator.semanticConfidence || "unverified"],
    ["Profile", [operator.semanticProfileId, operator.profileSource].filter(Boolean).join(" · ") || "-"],
    ["Width status", operator.widthStatus || "unknown"]
  ];
  if (operatorOrigin(operator)) {
    rows.push(["Operator origin", [operatorOrigin(operator), operator.semanticSource].filter(Boolean).join(" · ")]);
  }
  if (operator.origin === "expression") {
    const source = operator.source || {};
    rows.push(["Expression", source.expressionText || source.text || "-"],
      ...(source.expressionText && source.text && source.expressionText !== source.text ? [["Assignment expression", source.text]] : []),
      ["Target", source.target || "-"], ["Expression path", source.syntaxPath || "-"],
      ["Source", describeSpan(source.span)], ["Widths", describeWidths(operator)], ["Signedness", describeSignedness(operator)]);
    if (source.kind === "always" && source.ownerSpan) rows.push(["Process source", describeSpan(source.ownerSpan)]);
    addConversions(rows, "Result", operator.conversions);
  } else {
    if (operator.originalType) rows.push(["Original type", operator.originalType]);
    if (operator.span) rows.push(["Source", describeSpan(operator.span)]);
    if (operator.match?.token) rows.push(["Type match", [operator.match.token, operator.match.source].filter(Boolean).join(" · ")]);
    if (operator.reason) rows.push(["Reason", operator.reason]);
  }
  for (const [name, evidence] of Object.entries(operator.properties || {})) {
    rows.push([name, `${typeof evidence.value === "object" ? JSON.stringify(evidence.value) : String(evidence.value)} · ${evidence.source}`]);
  }
  for (const port of operator.ports || []) {
    const information = [port.direction || "unknown direction", port.role, port.roleSource, port.directionSource].filter(Boolean);
    if (operator.origin === "expression") information.push(describeWidths(port), describeSignedness(port));
    else information.push(`actual ${formatWidth(port.actualWidth)}`, `formal ${formatWidth(port.formalWidth)}`,
      `actual ${formatSigned(port.actualSigned)}`, `formal ${formatSigned(port.formalSigned)}`);
    rows.push([`Pin ${port.displayName || port.name}`, information.join(" · ")]);
    addConversions(rows, port.displayName || port.name, port.conversions);
  }
  for (const diagnostic of operator.diagnostics || []) rows.push(["Diagnostic", describeDiagnostic(diagnostic)]);
  return rows;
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
  const { selfWidth, evaluationWidth, connectionWidth, signed, evaluationSigned } = value;
  const signedness = signed === evaluationSigned ? formatSigned(signed) : `${formatSigned(signed)} · evaluation ${formatSigned(evaluationSigned)}`;
  return selfWidth === evaluationWidth && evaluationWidth === connectionWidth
    ? `${formatWidth(selfWidth)} ${signedness}` : `${describeWidths(value)} · ${signedness}`;
}

function describeWidths(value) {
  return `self ${formatWidth(value.selfWidth)} · evaluation ${formatWidth(value.evaluationWidth)} · connection ${formatWidth(value.connectionWidth)}`;
}

function describeSignedness(value) {
  return [formatSigned(value.signed), value.signedSource, `evaluation ${formatSigned(value.evaluationSigned)}`].filter(Boolean).join(" · ");
}

function addConversions(rows, subject, conversions) {
  for (const conversion of conversions || []) rows.push([`${subject} conversion`, [conversion.kind,
    `${formatWidth(conversion.fromWidth)} → ${formatWidth(conversion.toWidth)}`, conversion.reason].filter(Boolean).join(" · ")]);
}

function describeSpan(span) {
  return span?.line ? `Line ${span.line}, column ${span.column || 1}` : "-";
}

function formatWidth(value) { return Number.isSafeInteger(value) && value > 0 ? `${value}-bit` : "unknown width"; }
function formatSigned(value) { return typeof value === "boolean" ? value ? "signed" : "unsigned" : "unknown signedness"; }
