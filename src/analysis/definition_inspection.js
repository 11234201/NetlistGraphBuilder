import { inspectOperatorEvidence } from "./operator_inspection.js";

// Keep the properties API (including legacy display overrides) separate from
// the additional evidence needed below the selection summary.
export function inspectDefinition(node) {
  const { builtinInfo: builtin, libraryInfo: library, operatorInfo } = node;
  const operator = inspectOperatorEvidence(operatorInfo, {
    originalType: node.ref?.typeDisplayName || node.ref?.type || node.subtitle,
    inferenceSource: node.semanticInferenceSource ?? node.inferenceSource
  });
  const overview = [...operator.overview];
  const definitionRows = [];
  const details = [];
  function evidence(row) {
    definitionRows.push(row);
    details.push(row);
  }
  function highlight(row) {
    definitionRows.push(row);
    if (row[1]) overview.push(row);
  }
  if (node.inferenceSource) definitionRows.push(["Inference", node.inferenceSource]);
  if (builtin) {
    const gate = node.semanticGateKind ?? node.gateKind;
    const category = ["Cell category", builtin.category];
    if (gate === "blackbox" || gate === builtin.category) definitionRows.push(category);
    else evidence(category);
    highlight(["Logic status", builtin.status]);
    evidence(["Built-in families", builtin.sourceFamilies.join(", ")]);
    for (const [pin, inputs] of Object.entries(builtin.outputs)) {
      evidence([`Inputs for ${pin}`, inputs.length ? inputs.join(", ") : "constant"]);
    }
  }
  if (library) {
    definitionRows.push(["Library", library.name], ["Library file", library.sourceName]);
    highlight(["Library logic", library.logicStatus]);
    for (const [pin, expression] of Object.entries(library.functions || {})) evidence([`Function ${pin}`, expression]);
  }
  definitionRows.push(...operator.details);
  details.push(...operator.additional);
  // Bits and split endpoints share the conversion of the same formal pin.
  const formalConnections = new Map();
  for (const { rawPin, connectionConversion } of node.portDescriptors || []) {
    if (connectionConversion) formalConnections.set(rawPin, connectionConversion);
  }
  for (const [pin, conversion] of formalConnections) {
    highlight([`${pin} connection`, conversion.kind === "unresolved"
      ? `${conversion.direction} width conversion unresolved`
      : `${conversion.direction} · ${conversion.kind} · ${conversion.fromWidth} → ${conversion.toWidth} bits`]);
  }
  return {
    definitionRows,
    definitionPresentation: { overview, details: operatorInfo || builtin || library ? definitionRows : [] },
    definitionDisplay: { overview, details }
  };
}

export function inspectExpressionDefinition(operatorInfo) {
  return inspectDefinition({ operatorInfo });
}
