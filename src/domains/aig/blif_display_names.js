import { blifNumberSuffix } from "./blif_signal_name.js";

// A shortened label is for presentation only. Different definitions can
// share this label, including definitions with different name prefixes.
export function formatBlifSourceName(name) {
  const suffix = blifNumberSuffix(name);
  if (!suffix || (name.length === suffix.length + 1 && /^[A-Za-z]$/.test(name[0]))) return name;
  return suffix;
}

export function applyBlifDisplayNames(model) {
  const nodes = model.nodes.map((node) => {
    if (node.kind === "constant") return node;
    // Folded BUF/NOT names may sort before the real definition. Generated XOR
    // helpers have their own explicit spelling and must not impersonate a source.
    const definition = node.sourceRefs.find((ref) => !ref.alias && !ref.generatedFor);
    const generated = definition ? null : node.sourceRefs.find((ref) => !ref.alias && ref.generatedFor);
    const label = definition ? formatBlifSourceName(definition.id) : generated?.label || node.label;
    return label === node.label ? node : { ...node, label };
  });
  return { ...model, nodes };
}
