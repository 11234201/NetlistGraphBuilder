// BLIF v1/v2 use structural numbering. New BLIF imports use definition IDs.
// ABC DOT retains its version 1 identity policy.
export const AIG_NORMALIZATION_VERSION = 3;

export function isLegacyAigNormalizationVersion(version) {
  return version === 1 || version === 2;
}

export function isAigNormalizationVersion(version) {
  return version === AIG_NORMALIZATION_VERSION || isLegacyAigNormalizationVersion(version);
}

export function defaultAigNormalizationVersion(format) {
  return format === "abc-dot" || format === "dot" ? 1 : AIG_NORMALIZATION_VERSION;
}

// Search and Objects can point at either a name mapping or an unmapped
// physical source. A copy from a report or archive must still match this node.
export function aigBindingFor(node, binding) {
  if (!node || !binding || binding.nodeId != null && binding.nodeId !== node.id) return null;
  if (binding.signalId !== undefined) {
    return node.nameMappings?.find(row => row.nodeId === binding.nodeId && row.signalId === binding.signalId &&
      row.name === binding.name && row.usage === binding.usage && row.inverted === binding.inverted &&
      row.conflict === binding.conflict && row.line === binding.line) || null;
  }
  return node.sourceRefs?.find(ref => ref.id === binding.id && ref.label === binding.label &&
    ref.inverted === binding.inverted && ref.line === binding.line && ref.column === binding.column &&
    ref.alias === binding.alias && ref.generatedFor === binding.generatedFor) || null;
}

// A folded alias can be earlier in source order and can have opposite polarity.
// Constants and expanded helper gates do not have a unique defining signal.
export function aigDefinitionRef(node) {
  if (!node || !["pi", "po", "and"].includes(node.kind)) return null;
  let definition = null;
  for (const ref of node.sourceRefs || []) {
    if (ref.alias || ref.generatedFor) continue;
    if (definition) return null;
    definition = ref;
  }
  return definition;
}

export function aigSignalText(node) {
  return [node.id, node.label, ...(node.sourceRefs || []).flatMap(ref => [ref.id, ref.label]),
    ...(node.nameMappings || []).map(row => row.name)].join(" ");
}

export function matchesAigRoot(node, filter = "") {
  const term = filter.trim().toLowerCase();
  return !term || Boolean(node && (aigSignalText(node) + " " + node.kind).toLowerCase().includes(term));
}

export function aigMatchRank(term, { sourceId, mappedName, internalId, label, kind }) {
  const port = kind === "pi" || kind === "po";
  if (sourceId?.toLowerCase() === term) return port ? 0 : 1;
  if (mappedName?.toLowerCase() === term) return port ? 2 : 3;
  if (internalId?.toLowerCase() === term) return 4;
  if (label?.toLowerCase() === term) return 5;
  return 6;
}

const matchLabels = ["Source ID", "Source ID", "Mapped name", "Mapped name", "Internal ID", "Label"];
export function aigMatchLabel(rank) { return matchLabels[rank] || ""; }
