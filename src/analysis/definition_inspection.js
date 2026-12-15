import { inspectOperatorEvidence } from "./operator_inspection.js";

export function formatPinConversion({ kind, direction, fromWidth, toWidth }) {
  return kind === "unresolved" ? `${direction} width conversion unresolved`
    : `${direction} · ${kind} · ${fromWidth} → ${toWidth} bits`;
}

// Derive both projections from the same semantic facts. The remote interface
// retains its legacy subtitle, library spelling and missing-field placeholders.
export function inspectDefinition(node, signal) {
  const { builtinInfo: builtin, libraryInfo: library, operatorInfo } = node;
  const type = node.ref?.typeDisplayName || node.ref?.type;
  const inferenceSource = node.semanticInferenceSource ?? node.inferenceSource;
  const gateKind = node.semanticGateKind ?? node.gateKind;
  const gate = gateKind === "blackbox" && builtin ? builtin.category : gateKind;
  const operator = inspectOperatorEvidence(operatorInfo, { originalType: type || node.subtitle, inferenceSource });
  const { overview } = operator;
  const definitionRows = [], definitionAdditional = [];
  function record(label, value, section = definitionAdditional) {
    const row = [label, value];
    definitionRows.push(row);
    if (section !== overview || value) section?.push(row);
  }
  if (node.inferenceSource) record("Inference", node.inferenceSource, null);
  if (builtin) {
    record("Cell category", builtin.category, gate === builtin.category ? null : definitionAdditional);
    record("Logic status", builtin.status, overview);
    record("Built-in families", builtin.sourceFamilies.join(", "));
    for (const [pin, inputs] of Object.entries(builtin.outputs)) {
      record(`Inputs for ${pin}`, inputs.length ? inputs.join(", ") : "constant");
    }
  }
  const libraryRows = library && [["Library", library.name], ["Library file", library.sourceName]];
  if (library) {
    definitionRows.push(...libraryRows);
    record("Library logic", library.logicStatus, overview);
    for (const [pin, expression] of Object.entries(library.functions || {})) record(`Function ${pin}`, expression);
  }
  definitionRows.push(...operator.details);
  definitionAdditional.push(...operator.additional);
  // Split endpoints share the conversion of the same formal pin.
  const conversions = new Map();
  for (const { rawPin, connectionConversion } of node.portDescriptors || []) {
    if (connectionConversion) conversions.set(rawPin, connectionConversion);
  }
  for (const [pin, conversion] of conversions) record(`${pin} connection`, formatPinConversion(conversion), overview);
  const definitionPresentation = { overview, details: operatorInfo || builtin || library ? definitionRows : [] };
  const definition = { definitionRows, definitionPresentation, definitionAdditional };
  if (!node.kind) return definition; // A net's expression driver contributes only evidence.

  const isExpression = operatorInfo?.origin === "expression";
  const kind = ["Kind", isExpression ? "expression" : node.kind];
  const width = signal ? [["Width", signal.width]] : [];
  const summary = [kind, ["Label", node.label], ...width, ["Gate", gate || node.title || "-"],
    ["Cell type", node.subtitle || "-"], ["Inference", inferenceSource || "-"]];
  if (library) summary.push(["Library", `${library.name} (${library.sourceName})`]);
  const displaySummary = [kind, ...width];
  if (node.kind === "cell") {
    if (!isExpression && (type || node.subtitle)) displaySummary.push(["Cell type", type || node.subtitle]);
    if (!isExpression && gate) displaySummary.push(["Gate", gate]);
    if (inferenceSource) displaySummary.push(["Inference", inferenceSource]);
    if (library) displaySummary.push(...libraryRows);
    const overrides = [];
    if (node.hasExplicitTitle) overrides.push("Title · " + node.title);
    if (type && node.subtitle && node.subtitle !== type) overrides.push("Subtitle · " + node.subtitle);
    if (gateKind !== node.gateKind) overrides.push("Gate · " + node.gateKind);
    if (inferenceSource !== node.inferenceSource) overrides.push("Inference · " + node.inferenceSource);
    if (overrides.length) displaySummary.push(["Display override", overrides.join(" / ")]);
  }
  return { ...definition, summary, displaySummary, ...(isExpression && { isExpression }) };
}
