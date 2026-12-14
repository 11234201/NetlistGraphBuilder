const provenanceLabels = new Map([
  ["gtech", "GTECH operator"], ["premapped", "Known pre-mapping operator"], ["gate", "Ordinary gate-level MUX"],
  ["rtl", "RTL expression"], ["candidate", "Unverified candidate"], ["operator-profile", "Interface-verified operator"]
]);

// Emit each fact directly to its consumers. Properties named "Source",
// identical operand casts and repeated diagnostics remain independent.
export function inspectOperatorEvidence(operator, summary = {}) {
  const overview = [], details = [], additional = [];
  if (!operator) return { overview, details, additional };
  function record(row, section = additional) {
    details.push(row);
    section?.push(row);
  }

  const expression = operator.origin === "expression";
  const source = operator.source || {};
  const always = source.kind === "always";
  const origin = always ? `RTL ${source.alwaysKind || "always"}` : provenanceLabels.get(operator.provenance);
  const showOrigin = !expression || always;
  const operatorRow = ["Operator", [operator.family, operator.symbol].filter(Boolean).join(" · ") || "Unknown"];
  const label = operator.family && operator.family === operator.symbol ? ["Operator", operator.family] : operatorRow;
  const expressionText = ["Expression", source.expressionText || source.text || "-"];
  const target = ["Target", source.target || "-"];
  const location = ["Source", describeSpan(source.span)];
  const compact = operator.selfWidth === operator.evaluationWidth && operator.evaluationWidth === operator.connectionWidth;
  const sameSign = operator.signed === operator.evaluationSigned;
  const widths = expression && describeWidths(operator);
  if (expression) overview.push(expressionText, target);
  else overview.push(label);
  if (origin && showOrigin) overview.push(["Origin", origin]);
  if (expression) {
    const { signed, evaluationSigned } = operator;
    const signedness = sameSign ? formatSigned(signed)
      : `${formatSigned(signed)} · evaluation ${formatSigned(evaluationSigned)}`;
    overview.push(["Type", compact ? `${formatWidth(operator.selfWidth)} ${signedness}` : `${widths} · ${signedness}`]);
    if (source.span?.line) overview.push(location);
  }

  details.push(operatorRow);
  if (expression) additional.push(label);
  record(["Interface", operator.interfaceStatus || "unknown"], operator.interfaceStatus === "verified" ? additional : overview);
  record(["Confidence", operator.semanticConfidence || "unverified"]);
  record(["Profile", [operator.semanticProfileId, operator.profileSource].filter(Boolean).join(" · ") || "-"]);
  record(["Width status", operator.widthStatus || "unknown"], operator.widthStatus === "known" ? additional : overview);
  if (origin) {
    const row = ["Operator origin", [origin, operator.semanticSource].filter(Boolean).join(" · ")];
    record(row, showOrigin ? null : additional);
    if (showOrigin && operator.semanticSource && operator.semanticSource !== summary.inferenceSource) {
      additional.push(["Semantic source", operator.semanticSource]);
    }
  }
  if (expression) {
    details.push(expressionText);
    if (source.expressionText && source.text && source.expressionText !== source.text) record(["Assignment expression", source.text]);
    details.push(target);
    record(["Expression path", source.syntaxPath || "-"]);
    record(location, source.span?.line ? null : additional);
    record(["Widths", widths], compact ? additional : null);
    record(["Signedness", describeSignedness(operator)], sameSign ? additional : null);
    if (!sameSign && operator.signedSource) additional.push(["Signedness source", operator.signedSource]);
    if (always && source.ownerSpan) record(["Process source", describeSpan(source.ownerSpan)]);
  } else {
    const { originalType } = operator;
    if (originalType) record(["Original type", originalType], originalType === summary.originalType ? null : additional);
    if (operator.span) record(["Source", describeSpan(operator.span)]);
    if (operator.match?.token) record(["Type match", [operator.match.token, operator.match.source].filter(Boolean).join(" · ")]);
  }

  for (const conversion of operator.conversions || []) {
    const row = conversionRow("Result", conversion);
    overview.push(row);
    if (expression) details.push(row);
  }
  const diagnostics = operator.diagnostics || [];
  const reason = operator.reason && ["Reason", operator.reason];
  if (!expression && reason) record(reason, diagnostics.length ? additional : null);
  for (const [name, evidence] of Object.entries(operator.properties || {})) {
    const value = typeof evidence.value === "object" ? JSON.stringify(evidence.value) : String(evidence.value);
    record([name, `${value} · ${evidence.source}`]);
  }
  for (const port of operator.ports || []) {
    const name = port.displayName || port.name;
    const information = [port.direction || "unknown direction", port.role, port.roleSource, port.directionSource].filter(Boolean);
    if (expression) information.push(describeWidths(port), describeSignedness(port));
    else information.push(`actual ${formatWidth(port.actualWidth)}`, `formal ${formatWidth(port.formalWidth)}`,
      `actual ${formatSigned(port.actualSigned)}`, `formal ${formatSigned(port.formalSigned)}`);
    record([`Pin ${name}`, information.join(" · ")]);
    if (!port.conversions?.length) continue;
    const resultPin = expression && port.direction === "output" && port.role === "result";
    const mirrored = resultPin && resultMatcher(operator.conversions, port.conversions);
    for (const conversion of port.conversions) {
      const row = conversionRow(name, conversion);
      details.push(row);
      if (!resultPin) overview.push(row);
      else if (!mirrored(conversion)) additional.push(row);
    }
  }
  if (reason && !diagnostics.length) overview.push(reason);
  for (const [index, { code, reason, pin, span }] of diagnostics.entries()) {
    const message = [code, reason, pin, span && describeSpan(span)].filter(Boolean).join(" · ");
    record(["Diagnostic", message], index ? additional : null);
    if (!index) {
      const more = diagnostics.length > 1 ? ` · ${diagnostics.length - 1} more in details` : "";
      overview.push(["Diagnostic", message + more]);
    }
  }
  return { overview, details, additional };
}

// A result pin can introduce another stage. Match conversions in order
// within each stage without changing the source arrays.
function resultMatcher(records, pinRecords) {
  if (records === pinRecords) return () => true;
  const stages = new Map();
  for (let i = (records?.length || 0) - 1; i >= 0; i--) {
    const record = records[i];
    if (!stages.has(record.stage)) stages.set(record.stage, []);
    stages.get(record.stage).push(record);
  }
  return conversion => sameConversion(conversion, stages.get(conversion.stage)?.pop());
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
