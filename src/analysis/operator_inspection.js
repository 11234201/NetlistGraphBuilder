const provenanceLabels = new Map([
  ["gtech", "GTECH operator"], ["premapped", "Known pre-mapping operator"], ["gate", "Ordinary gate-level MUX"],
  ["rtl", "RTL expression"], ["candidate", "Unverified candidate"], ["operator-profile", "Interface-verified operator"]
]);

export function inspectOperatorDetails(operator) {
  if (!operator) return [];
  const rows = [
    ["Operator", [operator.family, operator.symbol].filter(Boolean).join(" · ") || "Unknown"],
    ["Interface", operator.interfaceStatus || "unknown"],
    ["Confidence", operator.semanticConfidence || "unverified"],
    ["Profile", [operator.semanticProfileId, operator.profileSource].filter(Boolean).join(" · ") || "-"],
    ["Width status", operator.widthStatus || "unknown"]
  ];
  if (provenanceLabels.has(operator.provenance)) {
    rows.push(["Operator origin", [provenanceLabels.get(operator.provenance), operator.semanticSource].filter(Boolean).join(" · ")]);
  }
  if (operator.origin === "expression") {
    const source = operator.source || {};
    rows.push(["Expression", source.text || "-"], ["Target", source.target || "-"], ["Expression path", source.syntaxPath || "-"],
      ["Source", describeSpan(source.span)], ["Widths", describeWidths(operator)], ["Signedness", describeSignedness(operator)]);
    addConversions(rows, "Result", operator.conversions);
  } else {
    if (operator.originalType) rows.push(["Original type", operator.originalType]);
    if (operator.span) rows.push(["Source", describeSpan(operator.span)]);
    if (operator.match?.token) rows.push(["Type match", [operator.match.token, operator.match.source].filter(Boolean).join(" · ")]);
    if (operator.reason) rows.push(["Reason", operator.reason]);
    for (const [name, evidence] of Object.entries(operator.properties || {})) {
      rows.push([name, `${typeof evidence.value === "object" ? JSON.stringify(evidence.value) : String(evidence.value)} · ${evidence.source}`]);
    }
  }
  for (const port of operator.ports || []) {
    const information = [port.direction || "unknown direction", port.role, port.roleSource, port.directionSource].filter(Boolean);
    if (operator.origin === "expression") information.push(describeWidths(port), describeSignedness(port));
    else information.push(`actual ${formatWidth(port.actualWidth)}`, `formal ${formatWidth(port.formalWidth)}`,
      `actual ${formatSigned(port.actualSigned)}`, `formal ${formatSigned(port.formalSigned)}`);
    rows.push([`Pin ${port.displayName || port.name}`, information.join(" · ")]);
    addConversions(rows, port.displayName || port.name, port.conversions);
  }
  for (const { code, reason, pin, span } of operator.diagnostics || []) {
    rows.push(["Diagnostic", [code, reason, pin, span && describeSpan(span)].filter(Boolean).join(" · ")]);
  }
  return rows;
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
